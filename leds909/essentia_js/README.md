# essentia.js — browser-side genre/mood (no Python sidecar)

Runs the SAME discogs-effnet genre model as `jev/brain_service.py`, plus the
dev-branch (2024) **mood classifier suite** — all entirely inside the VJ
console's browser (WASM + TF.js). Zero install, zero Python, survives
brain_service failures.

Two pipelines:
- **Genre**: discogs-effnet → 400 classes → bucket + top 5
- **Mood**: msd-musicnn backbone → 200-d embeddings → 5 heads
  (happy/sad/relaxed/aggressive/danceability) + emomusic
  valence/arousal (1-9 scale). Falls back to a genre-based heuristic
  when head confidence < 0.25.

## Contents

| File | What |
|---|---|
| `essentia_genre_mood.js` | The engine (ES module). `E909Genre.start(audioNode, ctx)` → `onUpdate({genres, bucket, mood})` |
| `test_genre.html` | Standalone test page (load an audio file or use mic, see top genres live) |
| `essentia-wasm.es.js` + `.web.wasm` | Essentia WASM (feature extraction) — from npm `essentia.js@0.1.3` |
| `essentia.js-model.es.js` | `EssentiaTFInputExtractor` + `TensorflowMusiCNN` (ESM) — used by the worklet |
| `essentia.js-model.umd.min.js` | Same classes (UMD) — used by the worker via importScripts |
| `vendor/tfjs.min.js` | TensorFlow.js 4.22.0 (local, no CDN) |
| `models/discogs_effnet/` | TF.js model.json + 11 weight shards (~40 MB, git-tracked) |
| `models/msd-musicnn-1/` | Mood backbone (embeddings, 3.1 MB) |
| `models/{mood_happy,mood_sad,mood_relaxed,mood_aggressive,danceability,emomusic}-msd-musicnn-1/` | Mood heads (80 KB each) |
| `model_labels/discogs_labels.js` | 400 discogs genre labels (order = model output order) |

## Architecture (validated end-to-end in Node, see HANDOFF)

```
audio node → AudioWorklet (mel-spectrogram 96 bands, 512/256 @16 kHz,
               128-frame patches, emit every ~1 s)
           → Worker (importScripts TF.js + UMD model class)
           → discogs-effnet → 400 activations
           → median-of-9 smoothing → top genres
           → bucket (techno/house/trance/dnb/…) + mood heuristic
```

- `E909Genre.onUpdate(info)` gets `info.genres` (top 5 `{name,score}`),
  `info.bucket` (matches the AUTO-mode genre buckets in TD), `info.mood`
  (v1 heuristic from genres; jamendo mood model can be added later with
  the same pattern — see notes in the module header).
- Mood is now REAL neural prediction (msd-musicnn heads + emomusic
  valence/arousal), vendored from the essentia.js dev branch (2024).
  The genre-based heuristic remains as fallback only.

## Serving

TD's webserver (port 9090) already serves the whole project folder, so the
console just needs:

```html
<script type="module">
import { E909Genre } from '/leds909/essentia_js/essentia_genre_mood.js';
</script>
```

Paths inside the module are resolved relative to itself (`import.meta.url`),
so no config needed.

## Test without TD

Any static file server over the project root works, e.g.:

```bat
python -m http.server 8000 --directory "C:\Users\josep\OneDrive\Escritorio\leds 909"
```

then open http://127.0.0.1:8000/leds909/essentia_js/test_genre.html

## License note

essentia.js is AGPL-3.0 (MTG/UPF). Fine for internal venue use; keep this
folder self-contained and don't mix its code into anything redistributed
outside the club without reviewing AGPL terms.
