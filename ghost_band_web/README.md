# The Ghost Band — browser version

Hum a melody and hear it on **Saung Gauk**, **Pattala** (and soon **Hne**).
Everything runs in the visitor's own browser, so there is no server, no waiting line and no sleeping.
The site is plain files, so GitHub Pages can host it with a fixed link.

## Files
| File | What it is |
|---|---|
| `index.html` | the page (design / layout) |
| `app.js` | page logic: record, live pitch view, mixer, downloads |
| `engine.js` | the "AI band": CREPE note listener + Saung / Pattala players (port of the Python scripts) |
| `demo/` | the two examples (Jingle Bells; Twinkle, Twinkle, Little Star): finished arrangements written by Claude, played with our own instruments |
| `crepe-tiny.onnx` | CREPE tiny pitch model (same model as torchcrepe `tiny`), 2 MB |
| `samples/` | baked instrument samples + `manifest.json` (made by `tools/bake_samples.py`) |
| `tools/bake_samples.py` | run once to make `samples/` from the original recordings |

## 1. Bake the samples (once, and again whenever samples change)
From the `Humming app build` folder:
```
python ghost_band_web\tools\bake_samples.py --saung saung_samples --pattala pattala_samples_final --out ghost_band_web\samples
```

## 2. Try it on your laptop
Browsers block these files when opened by double-click, so start a tiny local web server:
```
cd ghost_band_web
python -m http.server 8000
```
Open http://127.0.0.1:8000

## 3. Put it online (GitHub Pages, fixed link)
1. New GitHub repository, e.g. `ghost-band` (Public).
2. Upload everything inside `ghost_band_web` (including `samples/`).
3. Repository **Settings → Pages → Branch: main, folder: / (root) → Save**.
4. After 1–2 minutes the link is `https://<your-github-name>.github.io/ghost-band/`.
   Every later upload updates the same link.

## Settings that match the Python scripts
- Saung: `--sweet 0.5`, silk 0.5 (baked), `--auto_octave`
- Pattala: decay 0.35, denoise 1, high-pass 180 Hz (baked), room 0.15, `--auto_octave`, one hit per note
- Notes: same rules as `hum_notes.py` (tuning fix, key auto, held notes = one hit)
