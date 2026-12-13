"""Bake the instrument samples for the BROWSER version (run once, and again when samples change).

   python tools/bake_samples.py --saung ..\\saung_samples --pattala ..\\pattala_samples_final

Does the same per-sample processing as the Python players, so the browser doesn't have to:
  saung   : silk-string filter (same code as saung_play_midi_sweet.py, --silk 0.5)
  pattala : high-pass, denoise, trim silence, bamboo decay (same code as pattala_play_midi.py)
Writes small MP3s + samples/manifest.json next to index.html.
Per-note things (which sample, re-pitching, ring length, loudness, reverb) happen in the browser.
"""
import argparse, glob, os, json, numpy as np, soundfile as sf, librosa
from scipy.signal import stft, istft, butter, sosfilt, sosfiltfilt

p = argparse.ArgumentParser()
p.add_argument('--saung', default='saung_samples')
p.add_argument('--pattala', default='pattala_samples_final')
p.add_argument('--out', default=os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'samples'))
p.add_argument('--silk', type=float, default=0.5)
p.add_argument('--saung_max', type=float, default=5.0, help='keep at most this many seconds of each saung note')
p.add_argument('--decay', type=float, default=0.35)
p.add_argument('--denoise', type=float, default=1.0)
p.add_argument('--highpass', type=float, default=180)
a = p.parse_args()
SR = 48000


# ---------- saung: silk filter (copied from saung_play_midi_sweet.py) ----------
def silk_filter(x, amt):
    nper = 1024
    f, t, Z = stft(x, SR, nperseg=nper, noverlap=nper * 3 // 4)
    fc = 600 + (6000 - 5000 * amt) * np.exp(-t / (0.06 + 0.25 * (1 - amt)))
    G = 1 / (1 + (f[:, None] / fc[None, :]) ** 2)
    G = np.maximum(G, 10 ** (-40 / 20))
    _, y = istft(Z * G, SR, nperseg=nper, noverlap=nper * 3 // 4)
    y = y[:len(x)]
    bp = sosfilt(butter(2, [200, 500], 'band', fs=SR, output='sos'), y)
    y = y + 0.6 * amt * bp
    att = int((0.004 + 0.012 * amt) * SR); y[:att] *= np.sin(np.linspace(0, np.pi / 2, att)) ** 2
    return y / (np.abs(y).max() + 1e-9) * 0.9


def saung_sample(x):
    if a.silk > 0:
        x = silk_filter(x, a.silk)
    L = min(len(x), int(a.saung_max * SR)); x = x[:L].copy()
    f = min(L, int(0.08 * SR)); x[-f:] *= np.linspace(1, 0, f)
    return x


# ---------- pattala: clean (copied from pattala_play_midi.py) ----------
def pattala_sample(x):
    x = sosfiltfilt(butter(2, a.highpass, 'high', fs=SR, output='sos'), x)
    if a.denoise > 0:
        nper = 1024
        f, t, Z = stft(x, SR, nperseg=nper, noverlap=nper * 3 // 4)
        mag = np.abs(Z); fe = mag.mean(0)
        quiet = mag[:, fe <= np.percentile(fe, 20)]
        noise = quiet.mean(1, keepdims=True) if quiet.shape[1] else mag.min(1, keepdims=True)
        gain = np.clip((mag - a.denoise * 1.5 * noise) / (mag + 1e-12), 0, 1) ** 1.5
        _, x = istft(Z * gain, SR, nperseg=nper, noverlap=nper * 3 // 4)
    env = np.convolve(np.abs(x), np.ones(48) / 48, 'same'); thr = env.max() * 0.2
    on = int(np.argmax(env > thr)); x = x[max(0, on - int(0.002 * SR)):]
    L = min(len(x), int((a.decay * 5) * SR)); x = x[:L]
    t = np.arange(L) / SR
    x = x * np.exp(-t / a.decay)
    fo = min(L, int(0.02 * SR)); x[-fo:] *= np.linspace(1, 0, fo)
    return x / (np.abs(x).max() + 1e-9)


def bake(name, folder, fn):
    files = sorted(glob.glob(os.path.join(folder, '*.wav')))
    if not files:
        raise SystemExit(f'No .wav samples in "{folder}"')
    os.makedirs(os.path.join(a.out, name), exist_ok=True)
    notes = []
    for f in files:
        b = os.path.basename(f)
        try:
            note = int(b[:3]); cents = float(b.split('_')[-1][:-5])
        except ValueError:
            print('  skipping (name not like 069_..._+5.0c.wav):', b); continue
        x, sr = sf.read(f)
        x = np.asarray(x, float)
        if x.ndim > 1: x = x.mean(1)
        if sr != SR: x = librosa.resample(x, orig_sr=sr, target_sr=SR)
        y = fn(x)
        rel = f'{name}/{note:03d}.mp3'
        sf.write(os.path.join(a.out, rel), (y * 0.95).astype(np.float32), SR, format='MP3')
        notes.append({'note': note, 'cents': cents, 'file': rel})
    print(f'{name}: {len(notes)} samples, {librosa.midi_to_note(notes[0]["note"])} to {librosa.midi_to_note(notes[-1]["note"])}')
    return {'notes': notes}


man = {'sr': SR,
       'saung': bake('saung', a.saung, saung_sample),
       'pattala': bake('pattala', a.pattala, pattala_sample),
       'baked': {'silk': a.silk, 'decay': a.decay, 'denoise': a.denoise, 'highpass': a.highpass}}
with open(os.path.join(a.out, 'manifest.json'), 'w') as f:
    json.dump(man, f, indent=1)
size = sum(os.path.getsize(os.path.join(dp, fn)) for dp, _, fs in os.walk(a.out) for fn in fs) / 1e6
print(f'Wrote {os.path.abspath(a.out)}  ({size:.1f} MB)')
