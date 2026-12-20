/**
 * essentia_genre_mood.js — browser-side genre/mood inference for the 909 VJ console.
 *
 * Pipeline (all inside the browser, no Python sidecar needed):
 *   mic/loopback audio → AudioWorklet (essentia WASM mel-spectrogram, 512/256 @16 kHz)
 *     → 128×96 mel patches every ~1 s (patch hop 50%)
 *     → Worker (TF.js) → discogs-effnet genre activations (400 classes)
 *     → median smoothing → top genres → console UI / posted to TD
 *
 * Mood: predicted from the SAME discogs-effnet embeddings? No — jamendo mood
 * model needs its own effnet head; for v1 we derive a coarse mood tag from the
 * genre distribution (see moodFromGenres). Wiring for the jamendo mood model
 * is prepared (see MOOD_MODEL_URL) for when we convert it to TF.js.
 *
 * Serving: all assets are served by TD's webserver from this folder
 * (leds909/essentia_js/) — no CDN, fully offline.
 *
 * Exposes window.E909Genre for the console:
 *   E909Genre.start(audioNode)   — connect a WebAudio node (or default mic)
 *   E909Genre.stop()
 *   E909Genre.onUpdate = fn(info) — info: {genres:[{name,score}], mood, bpmless}
 *   E909Genre.state               — 'idle' | 'loading' | 'running' | 'error'
 */

// ---- paths relative to this file (TD webserver serves the whole project) ----
const BASE = new URL('.', import.meta.url);
const P = (p) => new URL(p, BASE).href;
const WASM_ES_URL     = P('./essentia-wasm.es.js');
const MODEL_ES_URL    = P('./essentia.js-model.es.js');
const MODEL_UMD_URL   = P('./essentia.js-model.umd.min.js');
const TFJS_URL        = P('./vendor/tfjs.min.js');
const GENRE_MODEL_URL = P('./models/discogs_effnet/model.json');
const LABELS_URL      = P('./model_labels/discogs_labels.js');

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
// The UMD build sets self.EssentiaModel = { TensorflowMusiCNN, ... }.
const WORKER_SRC = `
let model = null;
onmessage = async (e) => {
  const m = e.data;
  if (m.cmd === 'init') {
    try {
      importScripts(m.tfjsURL);            // self.tf
      importScripts(m.modelUMDURL);        // self.EssentiaModel
      model = new self.EssentiaModel.TensorflowMusiCNN(self.tf, m.modelURL);
      await model.initialize();
      self.postMessage({ type: 'ready' });
    } catch (err) {
      self.postMessage({ type: 'error', error: String(err) });
    }
  } else if (m.cmd === 'predict') {
    if (!model) return;
    try {
      const preds = await model.predict(m.features);
      self.postMessage({ type: 'predictions', predictions: preds[0] });
    } catch (err) {
      self.postMessage({ type: 'error', error: String(err) });
    }
  } else if (m.cmd === 'shutdown') {
    if (model) { try { model.dispose(); } catch (x) {} }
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

      // worker: TF.js + model (UMD via importScripts)
      this.worker = new Worker(this._workerScriptURL());
      this.worker.onmessage = (e) => this._onWorkerMsg(e.data);
      this.worker.postMessage({
        cmd: 'init',
        tfjsURL: TFJS_URL,
        modelUMDURL: MODEL_UMD_URL,
        modelURL: GENRE_MODEL_URL,
        modelClass: 'TensorflowMusiCNN',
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
      this._emitGenres(smooth);
    } else if (m.type === 'error') {
      this._setState('error', { error: m.error });
    }
  }

  _emitGenres(activations) {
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
    const mood = moodFromGenres(top);

    const info = { genres: top, bucket, mood, activations };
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
