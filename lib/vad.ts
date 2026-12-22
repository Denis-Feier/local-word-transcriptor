import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import v8 from 'node:v8';
import vm from 'node:vm';
import { SAMPLE_RATE } from './wav.ts';
import type { Detector, DetectorName } from '../types/audio.ts';
import type { VadConfig } from '../types/config.ts';
import type { Vad } from 'sherpa-onnx-node';

const require = createRequire(import.meta.url);

export const FRAME = 512; // 32 ms at 16 kHz, Silero's window size

const CALIBRATION_FRAMES = 10; // measure the room for ~320 ms before detecting speech
const MAX_CALIBRATED_FLOOR = 0.01; // -40 dBFS; anything louder at startup is the user already talking
const MAX_IDLE = 4; // spare Silero detectors kept for reuse: a reconnect with up to four mics takes them all back

/** A new Silero detector (sherpa-onnx's Vad): ~10 ms to load the model, ~3 MB of native memory. */
function createVad(model: string, threshold: number): Vad {
  const { Vad } = require('sherpa-onnx-node') as typeof import('sherpa-onnx-node');
  return new Vad({
    sileroVad: { model, threshold, minSilenceDuration: 0.1, minSpeechDuration: 0.1, windowSize: FRAME, maxSpeechDuration: 30 },
    sampleRate: SAMPLE_RATE,
    numThreads: 1,
    // On the CPU on purpose: a 2 MB model run on every 32 ms frame, where a GPU round trip costs more than it saves.
    provider: 'cpu',
    debug: false,
  }, 30);
}

let gc: (() => void) | null = null;
let gcSoon = false;

/**
 * A full garbage collection on the next turn of the event loop, so a dropped detector's native memory is freed now:
 * V8 does not see that memory, and on its own collects only after hundreds of them. (Not within the current turn:
 * sherpa-onnx frees a collected detector from a callback that Node runs only after it.) Node hides gc() unless
 * started with --expose-gc, so the flag is turned on just long enough to get it, as Jest's leak detector does.
 */
function collectSoon() {
  if (gcSoon) return;
  gcSoon = true;
  setImmediate(() => {
    gcSoon = false;
    gc ??= exposeGc();
    gc();
  });
}

/** Node's gc(), turned on just long enough to get it (Node hides it unless started with --expose-gc); a no-op where it cannot be had. */
export function exposeGc(): () => void {
  if (typeof globalThis.gc === 'function') return globalThis.gc;
  try {
    v8.setFlagsFromString('--expose-gc');
    return vm.runInNewContext('gc');
  } catch {
    return () => {}; // V8 collects them in its own time, as before
  } finally {
    v8.setFlagsFromString('--no-expose-gc');
  }
}

/**
 * Silero detectors for the whole server, reused (#4). Each one holds ~3 MB of native memory (its model and a 30 s
 * buffer) that V8 does not see, and sherpa-onnx cannot free one: a dropped detector stays until V8 happens to
 * collect it, and 300 of them took the server from 70 to 1,007 MB first. So a mic that goes away (connection closed,
 * mics changed) gives its detector back, reset() to a fresh state, and the next mic gets it. sherpa-onnx cannot change
 * a detector's threshold either, and each mic can have its own (per-mic profiles), so a spare goes only to a mic with
 * its threshold. Spares beyond `maxIdle` are dropped, oldest first, and so are spares whose threshold no mic is set to
 * any more (keep(), after the settings change); whatever is dropped is collected at once.
 */
type IdleDetector<V> = { model: string; threshold: number; vad: V };

/** V: what create() makes: sherpa's detectors, or a test's stand-ins. */
export class VadPool<V extends { reset(): void } = Vad> {
  create: (model: string, threshold: number) => V;
  maxIdle: number;
  collect: () => void;
  idle: IdleDetector<V>[];
  created: number;
  dropped: number;

  constructor({ create = createVad as unknown as (model: string, threshold: number) => V, maxIdle = MAX_IDLE, collect = collectSoon }: { create?: (model: string, threshold: number) => V; maxIdle?: number; collect?: () => void } = {}) { // without create, V is Vad
    this.create = create;
    this.maxIdle = maxIdle;
    this.collect = collect;
    this.idle = []; // oldest first
    this.created = 0;
    this.dropped = 0;
  }

  /** A detector with this threshold: the spare with it given back last, or a new one. */
  acquire(model: string, threshold: number) {
    const at = this.idle.findLastIndex((d) => d.model === model && d.threshold === threshold);
    if (at >= 0) return this.idle.splice(at, 1)[0].vad;
    const vad = this.create(model, threshold);
    this.created++;
    return vad;
  }

  /** Drop the spares with a threshold no mic is set to any more: they would never be handed out again. */
  keep(model: string, thresholds: Iterable<number>) {
    const wanted = new Set(thresholds);
    this.#drop((d) => d.model !== model || !wanted.has(d.threshold));
  }

  /** Take a detector back. reset() makes it as good as new and frees the speech it was holding. */
  release(vad: V, model: string, threshold: number) {
    vad.reset();
    this.idle.push({ model, threshold, vad });
    const extra = this.idle.length - this.maxIdle;
    if (extra > 0) this.#drop((d, i) => i < extra);
  }

  #drop(which: (d: IdleDetector<V>, i: number) => boolean) {
    const keep = this.idle.filter((d, i) => !which(d, i));
    if (keep.length === this.idle.length) return;
    this.dropped += this.idle.length - keep.length;
    this.idle = keep;
    this.collect();
  }
}

export const vadPool = new VadPool();

/**
 * Neural voice detector (Silero VAD via sherpa-onnx). Robust to background noise and
 * picks up quieter, farther-away voices than a loudness threshold.
 */
export class SileroDetector {
  name: DetectorName = 'silero';
  onsetFrames = 1; // Silero already debounces with minSpeechDuration
  model: string;
  pool: VadPool<Vad>;
  threshold: number;
  vad: Vad | null;

  constructor({ model, threshold, pool = vadPool }: { model: string; threshold: number; pool?: VadPool<Vad> }) {
    this.model = model;
    this.pool = pool;
    this.threshold = threshold;
    this.vad = pool.acquire(model, threshold);
  }

  /** sherpa-onnx cannot change a detector's threshold, so this swaps in one that has the new one; it re-settles within ~0.1 s. */
  setThreshold(threshold: number) {
    if (threshold === this.threshold || !this.vad) return;
    this.release();
    this.threshold = threshold;
    this.vad = this.pool.acquire(this.model, threshold);
  }

  isSpeech(samples: Float32Array) {
    const vad = this.vad as Vad; // a released detector is not asked again
    vad.acceptWaveform(samples);
    // We only use the detector's on/off state; segments are cut by our own Segmenter.
    while (!vad.isEmpty()) vad.pop();
    return vad.isDetected();
  }

  /** The mic is gone: give the detector back for the next one. This one is not used again. */
  release() {
    if (!this.vad) return;
    this.pool.release(this.vad, this.model, this.threshold);
    this.vad = null;
  }
}

/**
 * Loudness detector with an adaptive background-noise floor. Fallback when the Silero model is missing.
 */
export class EnergyDetector {
  name: DetectorName = 'energy';
  onsetFrames = 3; // ~100 ms of loud audio starts a segment
  minRms: number;
  noiseRatio: number;
  noiseFloor: number;
  calibration: number[] | null;

  constructor({ minRms, noiseRatio }: { minRms: number; noiseRatio: number }) {
    this.minRms = minRms;
    this.noiseRatio = noiseRatio;
    this.noiseFloor = minRms / noiseRatio;
    this.calibration = []; // levels of the first frames; null once calibrated
  }

  isSpeech(samples: Float32Array, level: number) {
    if (this.calibration) {
      // The quietest early frame is a good noise estimate even if the user starts talking right away.
      this.calibration.push(level);
      if (this.calibration.length === CALIBRATION_FRAMES) {
        this.noiseFloor = Math.min(...this.calibration, MAX_CALIBRATED_FLOOR);
        this.calibration = null;
      }
      return false;
    }
    const loud = level > Math.max(this.minRms, this.noiseFloor * this.noiseRatio);
    // Asymmetric tracking: the floor drops quickly in quiet moments and rises slowly with steady noise.
    this.noiseFloor += (level - this.noiseFloor) * (level < this.noiseFloor ? 0.05 : 0.002);
    return loud;
  }
}

export function createDetector(vadConfig: VadConfig): Detector {
  if (vadConfig.engine !== 'energy' && existsSync(vadConfig.sileroModel)) {
    try {
      return new SileroDetector({ model: vadConfig.sileroModel, threshold: vadConfig.sileroThreshold });
    } catch (err: any) {
      // e.g. sherpa-onnx's native library can't load (missing Visual C++ runtime on Windows): keep working.
      console.error(`Silero voice detector unavailable (${err.message}); using the loudness detector.`);
    }
  }
  return new EnergyDetector(vadConfig);
}
