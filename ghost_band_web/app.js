/* The Ghost Band - page logic: record, live pitch view, instant band, mixer. */
const $ = id => document.getElementById(id) || document.createElement('div');   // a missing element (old cached page) can't crash the app
const MAX_SEC = 20;
const status = (msg, cls = '') => { $('status').className = cls; $('status').innerHTML = msg; };

// ------------------------------------------------------------ state
let listener = null, humSec = 0, humAudio = null, humSR = 48000, notes = [];
let rec = null;                    // recording session
const tracks = {                   // the band (GarageBand-style rows)
  saung:   { title: 'Saung Gauk', my: 'စောင်းကောက်', sub: '(Burmese Harp)',             weight: 1.0, vol: 1, mute: false, data: null },
  pattala: { title: 'Pattala',    my: 'ပတ္တလား', sub: '(Burmese Xylophone)', weight: 0.8, vol: 1, mute: false, data: null },
  hne:     { title: 'Hne',        my: 'နှဲ', sub: '(Burmese Oboe)', weight: 0.7, vol: 1, mute: false, data: null },
  hum:     { title: 'Your hum',   sub: 'original',         weight: 0.6, vol: 1, mute: true,  data: null },
};

// ------------------------------------------------------------ loading (in the background - humming can start right away)
const ready = (async () => {
  try {
    let p1 = 0, p2 = 0; const bar = () => $('lbar').style.width = (40 * p1 + 60 * p2) + '%';
    await GB.loadModel('crepe-tiny.onnx'); p1 = 1; bar();
    await GB.loadSamples('samples/', p => { p2 = p; bar(); });
    $('loading').classList.add('gone');
  } catch (e) {
    $('loading').classList.add('err'); $('ltext').textContent = 'Could not load the instruments: ' + e.message;
    throw e;
  }
})();

// Hne: our trained DDSP model (17 MB) loads after the rest, so it never blocks humming
const hneReady = ready.then(() => GB.loadHne('hne/')).catch(e => { console.error('Hne could not load', e); return false; });

// ------------------------------------------------------------ pitch view (live line + note bars)
const COLOR = { saung: '#FFB45C', pattala: '#F0703A', hne: '#FFEBD2' };
const view = { frames: [], dur: MAX_SEC, playhead: -1 };
function drawView() {
  const cv = $('cv'), dpr = devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = W * dpr; cv.height = H * dpr; }
  $('hint').hidden = !!rec || notes.length > 0 || view.frames.length > 0;
  const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  const lo = 40, hi = demo ? 84 : 81, y = m => H - (m - lo) / (hi - lo) * H, x = t => t / view.dur * W;
  g.font = '11px Segoe UI, sans-serif';
  for (let m = lo; m <= hi; m++) {                      // staff: a line per semitone, C's labelled
    g.fillStyle = m % 12 === 0 ? 'rgba(255,180,92,.16)' : 'rgba(255,180,92,.05)';
    g.fillRect(0, y(m), W, 1);
    if (m % 12 === 0) { g.fillStyle = 'rgba(255,217,163,.45)'; g.fillText('C' + (m / 12 - 1), 4, y(m) - 3); }
  }
  g.fillStyle = 'rgba(242,139,44,.85)';                 // the notes the band will play
  if (demo) {                                           // an example: one colour per instrument, a line where a new section starts
    for (const [, t] of demo.sections) { g.fillStyle = 'rgba(255,217,163,.2)'; g.fillRect(x(t), 0, 1, H); }
    for (const e of notes) { if (tracks[e.who].mute) continue; const h = e.lead ? 5 : 3; g.fillStyle = COLOR[e.who]; g.globalAlpha = e.lead ? .95 : .4;
      g.beginPath(); g.roundRect(x(e.s), y(e.n) - h / 2, Math.max(2, x(e.e) - x(e.s) - 1), h, 2); g.fill(); }
    g.globalAlpha = 1;
  } else for (const e of notes) { const yy = y(e.n); g.globalAlpha = e.fill ? .4 : 1; g.beginPath(); g.roundRect(x(e.s), yy - 4, Math.max(3, x(e.e) - x(e.s)), 8, 3); g.fill(); }
  g.globalAlpha = 1;
  for (const [k, f, c] of view.frames) {                // live pitch from CREPE
    if (c < 0.5) continue;
    const m = 12 * Math.log2(f / 440) + 69;
    g.fillStyle = `rgba(255,217,163,${Math.min(1, (c - 0.4) * 1.5)})`;
    g.fillRect(x(k / 100), y(m) - 1, 2, 2);
  }
  if (view.playhead >= 0) { g.fillStyle = '#FFD9A3'; g.fillRect(x(view.playhead), 0, 2, H); }
}

// ------------------------------------------------------------ phone audio
// Phones only allow sound that is started by a tap, so the playback context is created/unlocked on
// the first tap anywhere. iPhone (Safari 17+): 'playback' = use the loud speaker and ignore the silent switch.
let actx = null, playing = null;
function setSession(type) { try { if (navigator.audioSession) navigator.audioSession.type = type; } catch (e) {} }
function unlockAudio() {
  if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)();
  if (actx.state !== 'running') actx.resume().catch(() => {});
  if (!unlockAudio.done) {          // a silent blip makes iOS treat the context as started by the user
    const b = actx.createBuffer(1, 1, 22050), s = actx.createBufferSource(); s.buffer = b; s.connect(actx.destination); s.start();
    unlockAudio.done = true;
  }
}
addEventListener('pointerdown', unlockAudio, true);
addEventListener('touchend', unlockAudio, true);
setSession('playback');

// ------------------------------------------------------------ recording
$('rec').onclick = () => rec ? stopRec() : startRec();

async function startRec() {
  if (playing) stopPlay();
  endDemo();
  unlockAudio(); setSession('play-and-record');
  let stream;
  try {   // browser voice "clean-up" damages long hummed notes, and auto gain turns up the room when you pause: both off
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 } });
  } catch (e) { status('Microphone blocked. Allow the mic for this page and try again.', 'err'); return; }
  const ctx = new AudioContext(), mic = ctx.createMediaStreamSource(stream), src = ctx.createBiquadFilter();
  src.type = 'highpass'; src.frequency.value = 85; mic.connect(src);          // no rumble (tables, steps, air conditioning)
  const lp1 = ctx.createBiquadFilter(), lp2 = ctx.createBiquadFilter();       // anti-alias before going to 16 kHz
  lp1.type = lp2.type = 'lowpass'; lp1.frequency.value = lp2.frequency.value = 7000;
  const merge = ctx.createChannelMerger(2), proc = ctx.createScriptProcessor(4096, 2, 1);
  src.connect(merge, 0, 0); src.connect(lp1).connect(lp2).connect(merge, 0, 1);
  merge.connect(proc); proc.connect(ctx.destination);
  const ratio = ctx.sampleRate / GB.CREPE_SR;
  rec = { ctx, stream, proc, raw: [], pos: 0, prev: 0, t0: performance.now() };
  listener = new GB.Listener((k, f, c) => view.frames.push([k, f, c]));
  notes = []; view.frames = []; view.dur = MAX_SEC; view.playhead = -1;
  if (playing) stopPlay(); setBandReady(false);
  let running = false;
  proc.onaudioprocess = e => {
    if (!rec) return;
    const raw = e.inputBuffer.getChannelData(0), flt = e.inputBuffer.getChannelData(1);
    rec.raw.push(new Float32Array(raw));
    // stream-resample to 16 kHz (linear) and hand to CREPE
    const out = []; let t = rec.pos;
    const N = flt.length;
    while (t <= N - 1) { const i = Math.floor(t), fr = t - i, a = i < 0 ? rec.prev : flt[i];
      const b = i + 1 < N ? flt[i + 1] : a;               // last sample of the chunk: nothing after it yet
      out.push(a + (b - a) * fr); t += ratio; }
    rec.pos = t - flt.length; rec.prev = flt[flt.length - 1];
    listener.push(Float32Array.from(out));
    if (!running) { running = true; listener.process().then(() => running = false); }
    let pk = 0; for (let i = 0; i < raw.length; i += 8) pk = Math.max(pk, Math.abs(raw[i]));
    rec.top = Math.max(rec.top || 0.05, pk); pk = pk / rec.top / 3;
    $('level').style.transform = `scale(${1 + Math.min(1, pk * 3) * 0.45})`;
  };
  $('recWrap').classList.add('recording'); $('recLabel').innerHTML = 'Listening<span class="dots"></span>';
  status('Hum close to the mic… the light line is your voice');
  const tick = () => {
    if (!rec) return;
    const s = (performance.now() - rec.t0) / 1000;
    $('timer').textContent = `${s.toFixed(1)} s / ${MAX_SEC} s`;
    drawView();
    if (s >= MAX_SEC) stopRec(); else requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

async function stopRec() {
  const r = rec; rec = null;
  r.proc.disconnect(); r.stream.getTracks().forEach(t => t.stop());
  $('recWrap').classList.remove('recording'); $('recLabel').textContent = 'Tap to hum';
  $('timer').textContent = 'max 20 s';
  humSR = r.ctx.sampleRate; r.ctx.close();
  setSession('playback');            // back to the loud speaker for the band
  const n = r.raw.reduce((a, c) => a + c.length, 0); humAudio = new Float32Array(n);
  let o = 0; for (const c of r.raw) { humAudio.set(c, o); o += c.length; }
  humSec = n / humSR;
  if (humSec < 1) { status('Too short, hum for at least a few seconds.', 'err'); return; }
  await makeBand();
}

// ------------------------------------------------------------ upload
$('file').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  if (playing) stopPlay();
  endDemo();
  try {
    await ready;
    status('Listening<span class="dots"></span>');
    const buf = await new OfflineAudioContext(1, 1, 48000).decodeAudioData(await f.arrayBuffer());
    const ctx = new OfflineAudioContext(1, Math.ceil(buf.duration * GB.CREPE_SR), GB.CREPE_SR);
    const s = ctx.createBufferSource(); s.buffer = buf; s.connect(ctx.destination); s.start();
    const x16 = (await ctx.startRendering()).getChannelData(0);
    humAudio = buf.getChannelData(0).slice(); humSR = buf.sampleRate; humSec = buf.duration;
    notes = []; view.frames = []; view.dur = Math.max(MAX_SEC, humSec); view.playhead = -1;
    listener = new GB.Listener((k, fq, c) => view.frames.push([k, fq, c]));
    listener.push(x16);
    const draw = setInterval(() => { drawView(); status(`Listening ${Math.round(100 * listener.done / (1 + listener.len / 160))}%`); }, 200);
    await listener.process();
    clearInterval(draw);
    await makeBand();
  } catch (err) { status('Could not read that file: ' + err.message, 'err'); }
};

// ------------------------------------------------------------ hum -> band
$('key').onchange = () => { if (listener && humAudio) makeBand(); };   // instant: no need to hum again
const NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];

async function makeBand() {
  if (playing) stopPlay();
  endDemo();
  $('rec').disabled = true;
  status('Finishing<span class="dots"></span>');
  try {
    if (!(await ready.then(() => true, () => false))) { status('The instruments could not load. Check the internet and reload.', 'err'); return; }
    await listener.process(true);                         // only the last few frames are left
    const want = $('key').value;
    // tidy the hum in its own key; a chosen key = move the whole melody there
    const L = listener;                                   // always start from the hum as recorded (this runs again when the key changes)
    if (L.saved) { L.buf.set(L.saved.buf); L.f0 = L.saved.f0.slice(); L.conf = L.saved.conf.slice(); } else L.saved = { buf: L.buf.slice(0, L.len), f0: L.f0.slice(), conf: L.conf.slice() };
    const res = GB.findNotes(listener, { key: want === 'none' ? 'none' : 'auto' });
    notes = res.notes;
    if (!notes.length) { drawView(); status('No melody heard. Hum a bit louder, closer to the mic.', 'err'); return; }
    // keep only the hummed notes; the room in between becomes silence
    GB.muteOutside(listener.buf.subarray(0, listener.len), GB.CREPE_SR, notes); GB.muteOutside(humAudio, humSR, notes);
    view.frames = view.frames.filter(([k]) => notes.some(e => k / 100 > e.s - .1 && k / 100 < e.e + .1));
    const full = GB.fillGaps(notes, res.key); notes = full.notes; GB.holdHum(listener, full.holds);
    let keyMsg = res.key ? `hummed in ${res.key}` : 'no snapping';
    let sh = 0;                                           // key move (semitones), 0 = as hummed
    if (want !== 'auto' && want !== 'none' && res.key) {
      sh = (NAMES.indexOf(want) - NAMES.indexOf(res.key) + 12) % 12; if (sh > 6) sh -= 12;   // nearest way up or down
      notes = notes.map(e => ({ ...e, n: e.n + sh }));
      keyMsg = `hummed in ${res.key} → playing in ${want} (${sh >= 0 ? '+' : ''}${sh})`;
    }
    const t = performance.now();
    const [sa, pa] = await Promise.all([GB.renderSaung(notes, humSec), GB.renderPattala(GB.restrike(notes))]);
    tracks.saung.data = sa; tracks.pattala.data = pa;
    // Hne follows the hum itself (its slides and vibrato), centred on the same notes the band plays
    if (!tracks.hne.loaded) status('Loading the Hne model<span class="dots"></span>');
    tracks.hne.loaded = await hneReady;
    tracks.hne.data = tracks.hne.loaded ? await GB.renderHne(listener, humSec, notes.filter(e => !e.fill)) : null;
    tracks.hum.data = humSR === GB.SR ? humAudio : await resample(humAudio, humSR, GB.SR);
    view.dur = Math.max(4, Math.min(view.dur, humSec + 0.5));   // zoom the view to the hum
    pos = 0; drawView(); setBandReady(true);
    status(`${notes.length} notes · ${keyMsg} · ready in ${Math.round(performance.now() - t)} ms ✦`);
    if (actx && actx.state === 'running') play(Math.max(0, notes[0].s - 0.3));      // skip the silence before the first note
    else status(`${notes.length} notes · ${keyMsg} — tap ▶ to listen`);
  } catch (e) { console.error(e); status('Something went wrong: ' + e.message, 'err'); }
  finally { $('rec').disabled = false; }
}

// ------------------------------------------------------------ the examples: two finished 30 s arrangements
// Everything is prepared in demo/ (one .mp3 per instrument + the notes), so they play at once and do not need the AI models.
const DEMOS = ['jingle', 'twinkle'], demoFiles = {};
let demo = null;
async function loadDemo(id) {
  const get = async f => { const r = await fetch('demo/' + f); if (!r.ok) throw new Error(f + ' is missing'); return r; };
  const dec = new OfflineAudioContext(1, 1, GB.SR), audio = async k => (await dec.decodeAudioData(await (await get(`${id}_${k}.mp3`)).arrayBuffer())).getChannelData(0);
  const [info, saung, pattala, hne] = await Promise.all([get(id + '.json').then(r => r.json()), ...['saung', 'pattala', 'hne'].map(audio)]);
  return { info, audio: { saung, pattala, hne } };
}
function endDemo() {                                      // back to the visitor's own hum
  if (!demo) return;
  for (const k in tracks) tracks[k].data = null;
  demo = null; notes = []; markDemo(); setBandReady(false);
}
function markDemo() { for (const d of DEMOS) $('demo-' + d).classList.toggle('on', !!demo && demo.id === d); }
async function playDemo(id) {
  if (rec || $('rec').disabled || playDemo.busy) return;
  const same = demo && demo.id === id;
  if (same && playing) { pause(); return; }                                // second tap = pause
  if (playing) stopPlay();
  playDemo.busy = true;
  try {
    if (!demoFiles[id]) { status('Loading the example<span class="dots"></span>'); demoFiles[id] = await loadDemo(id); }
    if (rec) return;                                                       // started humming meanwhile
    const { info, audio } = demoFiles[id], at = same && pos < bandDur() - .1 ? pos : 0;
    demo = { id, title: info.title, sections: info.sections };
    notes = Object.entries(info.band).flatMap(([who, l]) => l.map(([n, s, e, db, lead]) => ({ n, s, e, db, lead, who }))).sort((a, b) => a.s - b.s);
    for (const k in tracks) tracks[k].data = audio[k] || null;
    view.frames = []; view.dur = info.dur;
    setBandReady(true); markDemo(); play(at);
  } catch (e) { console.error(e); status('Could not load the example: ' + e.message, 'err'); }
  finally { playDemo.busy = false; }
}
for (const d of DEMOS) $('demo-' + d).onclick = () => playDemo(d);

async function resample(x, from, to) {
  const ctx = new OfflineAudioContext(1, Math.ceil(x.length * to / from), to);
  const b = ctx.createBuffer(1, x.length, from); b.copyToChannel(x, 0);
  const s = ctx.createBufferSource(); s.buffer = b; s.connect(ctx.destination); s.start();
  return (await ctx.startRendering()).getChannelData(0);
}

// ------------------------------------------------------------ instrument rows: controls (left) + animation (right)
const DL = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2v9M4 7l4 4 4-4M2 14h12"/></svg>';
function buildRows() {
  // right side: one block per instrument = its animation, with its controls under it
  // left side (bottom): the "Your hum" controls
  $('instSlot').innerHTML = ''; $('humSlot').innerHTML = '';
  for (const [k, t] of Object.entries(tracks)) {
    const row = document.createElement('div'); row.id = 'row-' + k;
    row.className = (k === 'hum' ? 'row' : 'row inst') + ' disabled';
    const ctl = `<div class="ctl"><h3>${t.my ? `<span class="my" lang="my">${t.my}</span>` : ''}<span class="en">${t.title}<small>${t.sub}</small></span></h3>` + (t.soon
      ? `<span class="soon">coming next</span>`
      : `<button class="mute ${t.mute ? '' : 'on'}" title="on / off">${t.mute ? 'OFF' : 'ON'}</button>
         <input type="range" min="0" max="1.5" step="0.01" value="${t.vol}" title="volume">
         <button class="dlbtn" title="Download this instrument">${DL} .wav</button>`) + `</div>`;
    row.innerHTML = k === 'hum' ? ctl : `<div class="anim" id="anim-${k}"></div>` + ctl;
    if (!t.soon) {
      const btn = row.querySelector('.mute'), sl = row.querySelector('input');
      btn.onclick = () => { t.mute = !t.mute; btn.classList.toggle('on', !t.mute); btn.textContent = t.mute ? 'OFF' : 'ON'; applyGains(); drawView(); };
      sl.oninput = () => { t.vol = +sl.value; applyGains(); };
      row.querySelector('.dlbtn').onclick = () => t.data && save(GB.wavBlob(t.data), `${demo ? demo.id + '_' : ''}${k}.wav`);
    }
    (k === 'hum' ? $('humSlot') : $('instSlot')).appendChild(row);
  }
  if (typeof GBAnim !== 'undefined') { GBAnim.mount('saung', $('anim-saung')); GBAnim.mount('hne', $('anim-hne')); GBAnim.mount('pattala', $('anim-pattala')); }
}
function setBandReady(on) {
  $('transport').classList.toggle('off', !on);
  for (const k of Object.keys(tracks)) $('row-' + k).classList.toggle('disabled', !on || !!tracks[k].soon || !tracks[k].data);
  if (!on) { $('pdur').textContent = $('ptime').textContent = '0:00'; $('seek').value = 0; }
  if (on) { $('seek').max = bandDur().toFixed(2); $('pdur').textContent = fmt(bandDur()); setPos(0); }
}
const live = k => tracks[k].data && !tracks[k].soon;
const weightOf = t => t.mute ? 0 : t.weight * t.vol;
const bandDur = () => Math.max(0, ...Object.keys(tracks).filter(live).map(k => tracks[k].data.length / GB.SR));
const fmt = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

$('dlMix').onclick = () => save(GB.wavBlob(GB.mixTracks(Object.keys(tracks).filter(live).map(k => ({ data: tracks[k].data, weight: demo ? weightOf(tracks[k]) / tracks[k].weight / GB.rmsGain(tracks[k].data) : weightOf(tracks[k]) })))), demo ? demo.id + '_mix.wav' : 'ghost_band_mix.wav');
$('dlMidi').onclick = () => notes.length && save(GB.midiBlob(notes), demo ? demo.id + '.mid' : 'notes_heard.mid');
function save(blob, name) { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); }

// ------------------------------------------------------------ playback with a timeline (play / pause / jump)
let pos = 0;                                   // where the music is (seconds) when paused
function setPos(p) {
  pos = Math.max(0, Math.min(p, bandDur()));
  $('seek').value = pos; $('ptime').textContent = fmt(pos);
  view.playhead = pos; drawView();
}
$('play').onclick = () => playing ? pause() : play(pos >= bandDur() - 0.05 ? 0 : pos);
$('seek').oninput = () => jump(+$('seek').value);
// click / drag on the pitch view to jump there
let dragging = false;
const cvTime = e => { const r = $('cv').getBoundingClientRect(); return (e.clientX - r.left) / r.width * view.dur; };
$('cv').addEventListener('pointerdown', e => { if (!notes.length || rec) return; dragging = true; jump(cvTime(e)); });
addEventListener('pointermove', e => { if (dragging) jump(cvTime(e)); });
addEventListener('pointerup', () => dragging = false);
function jump(p) { if (!notes.length) return; if (playing) play(p); else setPos(p); }

function play(from = 0) {
  unlockAudio();
  if (playing) stopSources();
  const master = actx.createDynamicsCompressor();          // safety limiter when sliders go up
  master.threshold.value = -3; master.ratio.value = 12; master.connect(actx.destination);
  const gains = {}, srcs = [], t0 = actx.currentTime + 0.05;
  const base = {}; let sum = 0;                            // same balance as the downloaded mix
  for (const k of Object.keys(tracks).filter(live)) { base[k] = demo ? 1 / tracks[k].weight : GB.rmsGain(tracks[k].data); sum += tracks[k].weight; }
  for (const k of Object.keys(tracks).filter(live)) {
    const t = tracks[k], b = actx.createBuffer(1, t.data.length, GB.SR); b.copyToChannel(t.data, 0);
    if (from >= b.duration) continue;
    const s = actx.createBufferSource(); s.buffer = b;
    const g = actx.createGain(); s.connect(g).connect(master); s.start(t0, from);
    gains[k] = g; srcs.push(s);
  }
  let next = 0; while (next < notes.length && notes[next].s < from) next++;
  playing = { srcs, gains, base, norm: demo ? 0.7 : 0.12 / Math.max(1, sum), t0: t0 - from, dur: bandDur(), master, next };
  applyGains();
  $('play').textContent = '❚❚'; dispatchEvent(new Event('ghostband:play'));
  const span = {}; for (const e of notes) { const s = span[e.who] ||= [e.n, e.n]; s[0] = Math.min(s[0], e.n); s[1] = Math.max(s[1], e.n); }   // lowest and highest note (per instrument in the example)
  const pk = Math.max(...notes.map(e => e.db));
  const me = playing;
  const tick = () => {
    if (playing !== me) return;
    const p = actx.currentTime - me.t0;
    if (p >= me.dur) { pause(); setPos(0); return; }
    if (!dragging) { pos = Math.max(0, p); $('seek').value = pos; }
    $('ptime').textContent = fmt(Math.max(0, p)); view.playhead = Math.max(0, p); drawView();
    if (demo) { const s = demo.sections.filter(([, t]) => t <= p + .05).pop(), msg = `${demo.title} · arranged by Claude (AI) · <b>${s ? s[0] : ''}</b>`; if (me.msg !== msg) status(me.msg = msg); }
    while (me.next < notes.length && notes[me.next].s <= p) {       // tell the animations: a note starts now
      const e = notes[me.next++];
      dispatchEvent(new CustomEvent('ghostband:note', { detail: { note: e.n, start: e.s, end: e.e, range: span[e.who],
        strength: Math.min(1, 10 ** ((e.db - pk) / 40)),
        instruments: Object.keys(tracks).filter(k => k !== 'hum' && (!demo || k === e.who) && !(k === 'hne' && e.fill) && live(k) && !tracks[k].mute) } }));
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
function applyGains() {
  if (!playing) return;
  for (const [k, g] of Object.entries(playing.gains))
    g.gain.setTargetAtTime(weightOf(tracks[k]) * playing.base[k] * playing.norm, actx.currentTime, 0.02);
}
function stopSources() {
  playing.srcs.forEach(s => { try { s.stop(); } catch (e) {} });
  playing.master.disconnect(); playing = null; dispatchEvent(new Event('ghostband:pause'));
}
function pause() {
  if (!playing) return;
  const p = actx.currentTime - playing.t0; stopSources();
  setPos(p); $('play').textContent = '▶';
}
const stopPlay = pause;
addEventListener('resize', drawView);
buildRows();
drawView();
