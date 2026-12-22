/**
 * Runs a GGUF speech model (Canary, Parakeet, ...) in-process with transcribe.cpp. GPU first (Metal on a Mac, Vulkan on
 * Windows and Linux): the library's "auto" backend picks the best accelerator. If the model cannot be loaded there, it
 * is loaded on the CPU; if the GPU later fails on a sentence the CPU can transcribe, the model stays on the CPU. A
 * sentence whose decoding stopped early (its output began repeating, or reached the model's limit) is no failure: its
 * text up to there is the answer, on whichever device.
 */
import path from 'node:path';
import type { TranscribeOptions, TranscribeResult } from '../../types/engine.ts';

/** What this engine needs from a loaded model: transcribe.cpp's TranscribeModel, or a test's stand-in. */
export type LoadedModel = {
  transcribe(samples: Float32Array, options: { language?: string; prompt?: string; timestamps?: 'word' }): Promise<{ text?: string; words?: { text: string; t1Ms: number }[] }>;
  dispose(): void;
  capabilities?: { languages?: readonly string[]; supportsStreaming?: boolean };
  supports?(feature: string): boolean;
  accepts?(family: { kind: string }): boolean;
  createSession?(): NativeSession;
  device?: DeviceInfo | null;
  backend?: string;
};
/** What streaming needs of transcribe.cpp's Session and Stream (#109). */
export type NativeSession = { stream(options: object): Promise<NativeStream>; dispose(): void };
export type NativeStream = { feed(samples: Float32Array): Promise<unknown>; finalize(): Promise<unknown>; reset(): void; readonly text: { committed: string; tentative: string } };

/**
 * Buffered streaming (#109): every step the model hears `leftMs` of audio it has already written, a `chunkMs` chunk
 * whose words it writes now, and `rightMs` of look-ahead, so a word appears chunk + right after it is said. Multiples
 * of 80 ms. NVIDIA's settings for Nemotron unified: 5600/80/240 (0.32 s), 5600/160/400 (0.56 s), 5600/560/560 (1.12 s).
 */
export type BufferedStream = { leftMs: number; chunkMs: number; rightMs: number };

/** One sentence streamed into the model while it is spoken. Words, once written, stay (append-only). */
export interface LiveStream {
  /** The next samples of the sentence; resolves to its text so far. */
  feed(samples: Float32Array): Promise<string>;
  /** Flushes the look-ahead held back and resolves to the whole text (the benchmark scores it; the app has its final). */
  finish(): Promise<string>;
  /** Ends the stream, so the model can take the next one. Idempotent. */
  close(): void;
}
/** What transcribe.cpp says about the device a model runs on. */
export type DeviceInfo = { kind?: string; deviceType?: string; name?: string };
export type LoadModel = (file: string, options: { backend: 'auto' | 'cpu' }) => Promise<LoadedModel>;

/**
 * transcribe.cpp's errors for a decoding it stopped early, with the text so far in `partialResult` (repeats dropped):
 * OutputRepetition ("run stopped: output began repeating") and OutputTruncated (the generation limit). They say what
 * the model wrote for this audio, not that the device failed.
 */
const STOPPED_EARLY = new Set(['OutputRepetition', 'OutputTruncated']);
const partialText = (err: any): string | null => (STOPPED_EARLY.has(err?.name) && typeof err.partialResult?.text === 'string' ? err.partialResult.text : null);

export class TranscribeCppEngine {
  supportsPrompt = false;
  /** kill() was called (the server is exiting, #62): a load that fails is not tried again on the CPU. */
  killed = false;
  modelPath: string;
  language: string;
  loadModel: LoadModel | undefined;
  model: LoadedModel | null;
  device: string | null;
  fallback: string | null;
  declare hint: string | undefined; // the language hint the model takes; load() sets it
  #session: NativeSession | null = null; // the session streams run in (openStream), made once

  constructor({ modelPath, language, load }: { modelPath: string; language: string; load?: LoadModel }) {
    this.modelPath = modelPath;
    this.language = language;
    this.loadModel = load; // tests stand in a fake loader: (path, options) => model
    this.model = null;
    this.device = null; // 'GPU (Metal)', 'CPU', ... once loaded
    this.fallback = null; // why the GPU was not used, when it was not
  }

  async #load(backend: 'auto' | 'cpu') {
    let loadModel: LoadModel | undefined = this.loadModel;
    if (!loadModel) {
      const { TranscribeModel } = await import('transcribe-cpp');
      loadModel = (file, options) => TranscribeModel.load(file, options);
    }
    if (this.killed) throw new Error('The model was not loaded: the server is stopping'); // killed while the library loaded
    // The native load starts right after this line; PROT-RUN-03 times its signal by it.
    if (process.env.DEBUG) console.log(`[transcribe.cpp] loading ${path.basename(this.modelPath)} on ${backend}`);
    return loadModel(this.modelPath, { backend });
  }

  async load() {
    try {
      this.model = await this.#load('auto');
    } catch (err: any) {
      if (this.killed) throw err; // the server is exiting (#62): no second load to wait for
      // The GPU could not take the model (a driver or memory problem): the CPU is slower but still works.
      this.fallback = err.message;
      this.model = await this.#load('cpu');
    }
    this.device = describeDevice(this.model);
    const { languages = [] } = this.model.capabilities ?? {};
    // Only pass a language hint the model knows; auto-detecting models (Parakeet) take none.
    this.hint = languages.includes(this.language) ? this.language : undefined;
    this.supportsPrompt = this.model.supports?.('context_prompt') === true;
  }

  async transcribe(samples: Float32Array, { prompt = '' }: TranscribeOptions = {}): Promise<TranscribeResult> {
    const options: { language?: string; prompt?: string } = {};
    if (this.hint) options.language = this.hint;
    if (this.supportsPrompt && prompt) options.prompt = prompt;
    const run = async (model: LoadedModel) => {
      try {
        return { text: (await model.transcribe(samples, options)).text ?? '' };
      } catch (err: any) {
        // Decoding stopped early: keep the text before it, on this device. Moving to the CPU for it cost a 2-hour
        // soak its GPU: the CPU, decoding the same audio a little differently, did not repeat, so the GPU was taken
        // to be at fault (STRESS-SOAK-08, 2026-11-09).
        const text = partialText(err);
        if (text === null) throw err;
        if (process.env.DEBUG) console.log(`[transcribe.cpp] ${err.message}: kept the text before it`);
        return { text: text.trim() };
      }
    };
    const loaded = this.model as LoadedModel; // transcribe() comes after load()
    try {
      return await run(loaded);
    } catch (err: any) {
      if (this.device === 'CPU') throw err;
      // The GPU failed on this sentence (e.g. out of video memory on a long one). If the CPU can transcribe it, the
      // GPU is at fault and the rest of the meeting runs on the CPU; if the CPU fails too, the audio is, and the model
      // stays on the GPU.
      let cpu: LoadedModel | null = null;
      let result;
      try {
        cpu = await this.#load('cpu');
        result = await run(cpu);
      } catch {
        cpu?.dispose();
        throw err;
      }
      loaded.dispose(); // and its session with it
      this.#session = null;
      this.model = cpu;
      this.device = 'CPU';
      this.fallback = err.message;
      return result;
    }
  }

  /**
   * The words of a whole sentence and when each one ends (s), for the benchmark's delay per word (#109); empty from a
   * model that gives no word times.
   */
  async wordEnds(samples: Float32Array): Promise<{ text: string; end: number }[]> {
    const result = await (this.model as LoadedModel).transcribe(samples, { ...(this.hint ? { language: this.hint } : {}), timestamps: 'word' });
    return (result.words ?? []).map((w) => ({ text: w.text.trim(), end: w.t1Ms / 1000 })).filter((w) => w.text);
  }

  /** The model writes text while it hears it (Nemotron unified: buffered streaming, #109). */
  get canStream() {
    const model = this.model;
    return Boolean(model?.capabilities?.supportsStreaming && model.createSession && model.accepts?.({ kind: 'parakeet_buffered' }));
  }

  /**
   * A stream for one sentence, told the language like a whole sentence would be. transcribe.cpp lets a model hold one
   * stream at a time: close() it before opening the next.
   */
  async openStream({ leftMs, chunkMs, rightMs }: BufferedStream): Promise<LiveStream> {
    if (!this.canStream) throw new Error(`${path.basename(this.modelPath)} cannot stream`);
    this.#session ??= (this.model as Required<LoadedModel>).createSession(); // canStream: it has sessions
    const stream = await this.#session.stream({
      language: this.hint,
      commitPolicy: 'stable_prefix',
      family: { kind: 'parakeet_buffered', leftMs, chunkMs, rightMs },
    });
    const text = () => {
      const { committed, tentative } = stream.text;
      return `${committed}${tentative}`.trim();
    };
    let closed = false;
    return {
      feed: async (samples) => (await stream.feed(samples), text()),
      finish: async () => (await stream.finalize(), text()),
      close: () => {
        if (closed) return;
        closed = true;
        stream.reset();
      },
    };
  }

  async unload() {
    this.#session?.dispose();
    this.#session = null;
    this.model?.dispose();
    this.model = null;
  }

  /**
   * Synchronous cleanup for process exit. A load in progress cannot be stopped, and exiting under it hangs (#62): the
   * transcriber waits for it and then unload()s the model.
   */
  kill() {
    this.killed = true;
    this.model?.dispose();
  }
}

// ggml names devices 'Metal' or 'MTL0', 'CUDA0', 'ROCm0', 'Vulkan0'...
const GPU_BACKENDS: Record<string, string> = { metal: 'Metal', mtl: 'Metal', cuda: 'CUDA', rocm: 'ROCm', vulkan: 'Vulkan' };

/** 'GPU (Metal)', 'CPU', ... from the device transcribe.cpp chose. */
export function describeDevice(model: LoadedModel) {
  let info: DeviceInfo | null | undefined = null;
  try {
    info = model.device;
  } catch {
    // a build that does not report its device
  }
  const backend = String(model.backend ?? info?.kind ?? '').toLowerCase();
  const known = Object.keys(GPU_BACKENDS).find((k) => backend.startsWith(k));
  const gpu = known ? GPU_BACKENDS[known] : (['gpu', 'igpu'].includes(info?.deviceType as string) ? (info as DeviceInfo).name || backend : null);
  return gpu ? `GPU (${gpu})` : 'CPU';
}
