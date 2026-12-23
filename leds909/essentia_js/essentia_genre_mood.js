/**
 * essentia_genre_mood.js — browser-side genre + mood inference for the 909 VJ console.
 *
 * Two independent pipelines, all inside the browser (no Python sidecar):
 *
 *  GENRE (discogs-effnet):
 *    audio → AudioWorklet (WASM mel 512/256 @16 kHz, 128×96 patches ~1/s)
 *      → Worker (TF.js TensorflowMusiCNN) → 400 genre activations
 *      → median-of-9 smoothing → top 5 + bucket (matches auto_vj buckets)
 *
 *  MOOD (dev-branch models, 2024):
 *    same mel patches → msd-musicnn backbone → 200-d EMBEDDINGS
 *      → 5 tiny heads (happy/sad/relaxed/aggressive/danceability)
 *      → emomusic head → valence/arousal (1-9 scale)
 *    mood tag = argmax head, renormalized; arousal/valence for scene intensity.
 *
 * Serving: all assets served from this folder by TD's webserver (or any static
 * server over the project root) — no CDN, fully offline.
 *
 * Exposes:
 *   E909Genre.start(audioNode, ctx) / .stop()
 *   E909Genre.onUpdate = fn(info) — info: {genres, bucket, mood, valence, arousal,
 *                                        danceability, rawHeads}
 *   E909Genre.state — 'idle' | 'loading' | 'running' | 'error'
 */

// ---- paths relative to this file (TD webserver serves the whole project) ----
const BASE = new URL('.', import.meta.url);
const P = (p) => new URL(p, BASE).href;
const WASM_ES_URL     = P('./essentia-wasm.es.js');
const MODEL_ES_URL    = P('./essentia.js-model.es.js');
const MODEL_UMD_URL   = P('./essentia.js-model.umd.js');   // dev branch: has embeddings arg
const TFJS_URL        = P('./vendor/tfjs.min.js');
const GENRE_MODEL_URL = P('./models/discogs_effnet/model.json');
const LABELS_URL      = P('./model_labels/discogs_labels.js');

// Mood: one backbone + tiny heads (all msd-musicnn-1 family, embeddings=200)
const MOOD_BACKBONE_URL = P('./models/msd-musicnn-1/model.json');
const MOOD_HEADS = {
  mood_happy:      { url: P('./models/mood_happy-msd-musicnn-1/model.json'),      pos: 0 },
  mood_sad:        { url: P('./models/mood_sad-msd-musicnn-1/model.json'),          pos: 1 },
  mood_relaxed:    { url: P('./models/mood_relaxed-msd-musicnn-1/model.json'),      pos: 1 },
  mood_aggressive: { url: P('./models/mood_aggressive-msd-musicnn-1/model.json'),   pos: 0 },
  danceability:    { url: P('./models/danceability-msd-musicnn-1/model.json'),     pos: 0 },
};
const EMOMUSIC_URL = P('./models/emomusic-msd-musicnn-1/model.json');

// Coarse genre buckets used by AUTO mode (must match auto_vj buckets in TD).
const GENRE_BUCKETS = {
  techno:   ['Electronic---Techno', 'Electronic---Minimal', 'Electronic---Industrial'],
  house:    ['Electronic---House', 'Electronic---Deep House', 'Electronic---Tech House',
             'Electronic---Disco', 'Electronic---Funky House'],
  trance:   ['Electronic---Trance', 'Electronic---Psy-Trance', 'Electronic---Progressive House'],
  dnb:      ['Electronic---Drum n Bass', 'Electronic---Jungle', 'Electronic---Breakbeat',
             'Electronic---Breakcore', 'Electronic---Hardcore'],
  dubstep:  ['Electronic---Dubstep', 'Electronic---Electro'],
  downtempo:['Electronic---Downtempo', 'Electronic---Ambient', 'Electronic---Trip-Hop',
             'Electronic---IDM', 'Electronic---Chillwave'],
  hiphop:   ['Hip Hop---Boom Bap', 'Hip Hop---Trap', 'Rap', 'Hip Hop'],
  reggae:   ['Reggae---Dancehall', 'Reggae---Dub', 'Reggae'],
  rock:     ['Rock---Indie Rock', 'Rock---Alternative Rock', 'Rock---Punk',
             'Rock---Hard Rock', 'Rock---Metal'],
  latin:    ['Latin---Salsa', 'Latin---Reggaeton', 'Latin---Cumbia', 'Latin---Bachata',
             'Latin---Merengue', 'Pop---Latin Pop'],
};

// Coarse mood heuristics from top genre energy (v1; jamendo model later).
// NOTE: order matters — downtempo/chill checked before party/dance.
function moodFromGenres(topGenres) {
  const g = topGenres.map(t => t.name).join(' ').toLowerCase();
  if (/techno|hardcore|industrial|drum n bass|jungle|breakcore/.test(g)) return 'aggressive';
  if (/downtempo|ambient|trip-hop|idm|chillwave/.test(g)) return 'chill';
  if (/trance|house|disco|electro|dubstep/.test(g)) return 'party';
  if (/hip hop|trap|rap|reggaeton|dancehall/.test(g)) return 'groovy';
  if (/rock|punk|metal/.test(g)) return 'energetic';
  if (/reggae|salsa|cumbia|latin|merengue/.test(g)) return 'happy';
  if (/jazz|blues|soul|funk/.test(g)) return 'relaxed';
  return 'neutral';
}

// Feature worklet: runs INSIDE the audio thread.
// Loaded with audioWorklet.addModule(url, {type:'module'}) so it can
// import the essentia-wasm.es.js module (ESM) directly.
// Ported from MTG/essentia.js discogs-autotagging demo (AGPL-3.0, MTG/UPF).
const WORKLET_SRC = `
import { EssentiaWASM } from '${WASM_ES_URL}';
import { EssentiaTFInputExtractor } from '${MODEL_ES_URL}';

const patchSize = 128;   // frames per mel patch (~3 s @16 kHz)
const melBands  = 96;

class FeatureExtractProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    // the es.js build auto-instantiates: EssentiaWASM IS the module instance
    this.extractor = new EssentiaTFInputExtractor(EssentiaWASM, 'musicnn');
    this.frameSize = 512;
    this.hopSize = 256;
    this.frameBuf = new Float32Array(this.frameSize);
    this.hopBuf = new Float32Array(this.hopSize);
    this.hopFilled = 0;
    this.frameFilled = 0;
    this.mel = [];                 // rolling rows of mel spectra (Float32Array(96) each)
    this.rsAcc = 0;                // resample accumulator (host SR -> 16 kHz)
    this.patchHop = 0;
    this.patchHopSize = Math.floor(patchSize * 0.5);  // emit every ~1 s
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const ch = input[0];
    const ratio = 16000 / sampleRate;

    for (let i = 0; i < ch.length; i++) {
      // naive linear resample to 16 kHz
      this.rsAcc += ratio;
      if (this.rsAcc < 1) continue;
      this.rsAcc -= 1;
      const s = ch[i];

      // hop buffer
      this.hopBuf[this.hopFilled++] = s;
      if (this.hopFilled === this.hopSize) {
        this.hopFilled = 0;
        // frame buffer with 50% overlap: shift left by hop, append hop
        this.frameBuf.copyWithin(0, this.hopSize);
        this.frameBuf.set(this.hopBuf, this.frameSize - this.hopSize);
        this.frameFilled = this.frameSize;

        const feat = this.extractor.compute(this.frameBuf);
        this.mel.push(feat.melSpectrum);
        if (this.mel.length > patchSize) this.mel.shift();

        this.patchHop++;
        if (this.patchHop === this.patchHopSize && this.mel.length === patchSize) {
          this.patchHop = 0;
          // structured-cloneable copy
          this.port.postMessage({
            melSpectrum: this.mel.map(r => Array.from(r)),
            frameSize: patchSize, melBandsSize: melBands, patchSize: patchSize,
          });
        }
      }
    }
    return true;
  }
}
registerProcessor('feature-extract-processor', FeatureExtractProcessor);
`;

// Inference worker (classic worker, importScripts): TF.js + essentia model UMD.
// The dev-branch UMD sets self.EssentiaModel and its predict() accepts
// (features, zeroPadding, embeddings=true) to tap the musicnn penultimate layer.
// We run BOTH: genre model (discogs-effnet) on mel patches, and mood
// (msd-musicnn backbone embeddings -> 5 heads + emomusic) on the same patches.
const WORKER_SRC = `
let genreModel = null;
let moodBackbone = null;
let moodHeads = {};      // name -> {model, pos}
let emomusic = null;

async function initAll(m) {
  importScripts(m.tfjsURL);            // self.tf
  importScripts(m.modelUMDURL);        // self.EssentiaModel (dev branch, embeddings patch)

  genreModel = new self.EssentiaModel.TensorflowMusiCNN(self.tf, m.genreURL);
  await genreModel.initialize();
  self.postMessage({ type: 'status', msg: 'genre model ready' });

  if (m.mood) {
    moodBackbone = new self.EssentiaModel.TensorflowMusiCNN(self.tf, m.mood.backboneURL);
    await moodBackbone.initialize();
    for (const [name, cfg] of Object.entries(m.mood.heads)) {
      const mm = await self.tf.loadGraphModel(cfg.url);
      moodHeads[name] = { model: mm, pos: cfg.pos };
    }
    emomusic = await self.tf.loadGraphModel(m.mood.emomusicURL);
    self.postMessage({ type: 'status', msg: 'mood models ready' });
  }
  self.postMessage({ type: 'ready' });
}

function avgRows(arr) {
  const n = arr.length;
  const s = arr.reduce((a, r) => [a[0] + r[0], a[1] + r[1]], [0, 0]);
  return [s[0] / n, s[1] / n];
}

onmessage = async (e) => {
  const m = e.data;
  if (m.cmd === 'init') {
    try { await initAll(m); }
    catch (err) { self.postMessage({ type: 'error', error: String(err) }); }
  } else if (m.cmd === 'predict') {
    if (!genreModel) return;
    try {
      const f = m.features;
      // genre (full patch, no padding needed if patch complete)
      const preds = await genreModel.predict(f, true);
      let genre = preds.length ? preds[0] : preds;

      // mood: embeddings from the same patch (patchSize ok for backbone)
      let mood = null;
      if (moodBackbone) {
        try {
          const embs = await moodBackbone.predict(f, true, true);
          const e0 = embs.length === 1 ? embs[0] : embs;  // [1][200] or [200]
          const rows = Array.isArray(e0[0]) ? e0 : [e0];
          const emb = rows.map(r => Array.from(r));
          const inputTensor = self.tf.tensor2d(emb, [emb.length, 200]);
          const emoTensor = self.tf.tensor3d(emb.map(x => [x]), [emb.length, 1, 200]);
          const heads = {};
          for (const [name, h] of Object.entries(moodHeads)) {
            const o = h.model.execute(inputTensor).arraySync();
            heads[name] = avgRows(o)[h.pos];
          }
          const eo = emomusic.execute(emoTensor).arraySync();
          const [valence, arousal] = avgRows(eo);
          inputTensor.dispose(); emoTensor.dispose();
          mood = { heads, valence, arousal };
        } catch (merr) {
          self.postMessage({ type: 'status', msg: 'mood fail: ' + String(merr).slice(0,80) });
        }
      }
      self.postMessage({ type: 'predictions', predictions: genre, mood });
    } catch (err) {
      self.postMessage({ type: 'error', error: String(err) });
    }
  } else if (m.cmd === 'shutdown') {
    for (const mn of [genreModel, moodBackbone, ...Object.values(moodHeads).map(h => h.model), emomusic])
      if (mn) { try { mn.dispose(); } catch (x) {} }
    self.postMessage({ type: 'shutdown' });
  }
};
`;

// Median-of-K smoother for activation stability (from the demo's ActivationSmoother).
class ActivationSmoother {
  constructor(memorySize = 9) { this.memorySize = memorySize; this.memory = []; }
  push(activations) {
    this.memory.push(activations);
    if (this.memory.length > this.memorySize) this.memory.shift();
    const n = this.memory.length;
    const out = new Array(activations.length);
    for (let i = 0; i < activations.length; i++) {
      const col = this.memory.map(a => a[i]).sort((x, y) => x - y);
      out[i] = col[Math.floor(col.length / 2)];
    }
    return out;
  }
}

class GenreMoodEngine {
  constructor() {
    this.state = 'idle';
    this.onUpdate = null;
    this.smoother = new ActivationSmoother(9);
    this.audioCtx = null;
    this.workletNode = null;
    this.worker = null;
    this.labels = null;
    this.running = false;
  }

  _setState(s, extra) {
    this.state = s;
    if (this.onUpdate) this.onUpdate({ state: s, ...(extra || {}) });
    console.info('[E909Genre] state:', s, extra || '');
  }

  _workerScriptURL() {
    const src = WORKER_SRC;
    const blob = new Blob([src], { type: 'application/javascript' });
    return URL.createObjectURL(blob);
  }

  _workletURL() {
    const blob = new Blob([WORKLET_SRC], { type: 'application/javascript' });
    return URL.createObjectURL(blob);
  }

  async start(sourceNode, audioCtx) {
    if (this.running) return;
    this._setState('loading');
    try {
      // labels (fetch + eval the array literal; file has trailing comma & single
      // quotes, so plain JSON.parse won't work)
      const labSrc = await (await fetch(LABELS_URL)).text();
      const arrText = labSrc.slice(
        labSrc.indexOf('const labels = [') + 16,
        labSrc.indexOf('];', labSrc.indexOf('const labels = [')));
      this.labels = arrText.split(/\n/).map(s => s.trim().replace(/^['"]|['"],?$/g, ''))
        .filter(s => s.length > 0 && s !== ']');

      this.audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      await this.audioCtx.resume();

      // worker: TF.js + models (UMD via importScripts)
      this.worker = new Worker(this._workerScriptURL());
      this.worker.onmessage = (e) => this._onWorkerMsg(e.data);
      this.worker.postMessage({
        cmd: 'init',
        tfjsURL: TFJS_URL,
        modelUMDURL: MODEL_UMD_URL,
        genreURL: GENRE_MODEL_URL,
        mood: {
          backboneURL: MOOD_BACKBONE_URL,
          heads: Object.fromEntries(
            Object.entries(MOOD_HEADS).map(([n, c]) => [n, { url: c.url, pos: c.pos }])),
          emomusicURL: EMOMUSIC_URL,
        },
      });

      // worklet: features (module type — it ESM-imports the essentia WASM)
      await this.audioCtx.audioWorklet.addModule(this._workletURL(), { type: 'module' });

      this.workletNode = new AudioWorkletNode(this.audioCtx, 'feature-extract-processor', {
        numberOfInputs: 1, numberOfOutputs: 0,
      });
      this.workletNode.port.onmessage = (e) => {
        if (e.data && e.data.melSpectrum && this.worker) {
          this.worker.postMessage({ cmd: 'predict', features: e.data });
        }
      };

      if (sourceNode) sourceNode.connect(this.workletNode);
      this.running = true;
      this._setState('running');
    } catch (err) {
      this._setState('error', { error: String(err) });
    }
  }

  _onWorkerMsg(m) {
    if (m.type === 'ready') {
      // model loaded; run a zero-warmup so first real patch isn't slow
      const zero = { melSpectrum: Array(128).fill(Array(96).fill(0)), frameSize: 128, melBandsSize: 96, patchSize: 128 };
      this.worker.postMessage({ cmd: 'predict', features: zero });
    } else if (m.type === 'predictions') {
      const smooth = this.smoother.push(m.predictions);
      this._emit(smooth, m.mood);
    } else if (m.type === 'status') {
      console.info('[E909Genre]', m.msg);
    } else if (m.type === 'error') {
      this._setState('error', { error: m.error });
    }
  }

  _emit(activations, moodResult) {
    if (!this.labels) return;
    const pairs = activations
      .map((score, i) => ({ name: this.labels[i] || ('class' + i), score }))
      .sort((a, b) => b.score - a.score);
    const top = pairs.slice(0, 5);

    // bucket score: sum of member genres (renormalized)
    const bucketScores = {};
    for (const [bucket, members] of Object.entries(GENRE_BUCKETS)) {
      let s = 0;
      for (const m of members) {
        const idx = this.labels.indexOf(m);
        if (idx >= 0) s += activations[idx] || 0;
      }
      bucketScores[bucket] = s;
    }
    const bucket = Object.entries(bucketScores).sort((a, b) => b[1] - a[1])[0][0];

    // mood: real heads if available, else genre heuristic
    let mood = moodFromGenres(top);
    let valence = null, arousal = null, danceability = null, rawHeads = null;
    if (moodResult && moodResult.heads) {
      rawHeads = moodResult.heads;
      danceability = moodResult.heads.danceability ?? null;
      valence = moodResult.valence ?? null;
      arousal = moodResult.arousal ?? null;
      const tagMap = {
        mood_happy: 'happy', mood_sad: 'sad', mood_relaxed: 'relaxed',
        mood_aggressive: 'aggressive',
      };
      const best = Object.entries(tagMap)
        .map(([k, tag]) => ({ tag, score: moodResult.heads[k] || 0 }))
        .sort((a, b) => b.score - a.score)[0];
      if (best && best.score > 0.25) mood = best.tag;   // else keep heuristic
    }

    const info = { genres: top, bucket, mood, valence, arousal, danceability,
                   rawHeads, activations };
    if (this.onUpdate) this.onUpdate(info);
  }

  stop() {
    this.running = false;
    if (this.workletNode) { try { this.workletNode.disconnect(); } catch (e) {} this.workletNode = null; }
    if (this.worker) { this.worker.terminate(); this.worker = null; }
    this._setState('idle');
  }
}

const engine = new GenreMoodEngine();
window.E909Genre = engine;
export { engine as E909Genre, GenreMoodEngine, GENRE_BUCKETS, moodFromGenres };
