// Declarations for dependencies that ship none: only the surface this app uses (docs/typescript-migration.md, E11).

// Inside the desktop app the server runs as an Electron utility process, which gives it a port to its parent;
// desktop/main.ts sends 'shutdown' over it (server.ts). Node's own types do not know the port.
declare namespace NodeJS {
  interface Process {
    parentPort?: { on(event: 'message', listener: (e: { data: unknown }) => void): void };
  }
}

declare module 'sherpa-onnx-node' {
  /** The Silero voice detector's settings, as lib/vad.ts builds them. */
  export interface SileroVadConfig {
    model: string;
    threshold: number;
    minSilenceDuration: number;
    minSpeechDuration: number;
    windowSize: number;
    maxSpeechDuration: number;
  }

  export interface VadConfig {
    sileroVad: SileroVadConfig;
    sampleRate: number;
    numThreads: number;
    provider: string; // 'cpu' here: a 2 MB model on every 32 ms frame, where a GPU round trip costs more than it saves
    debug: boolean;
  }

  /** A stretch of speech the detector cut out; the app ignores these (its own Segmenter cuts sentences). */
  export interface SpeechSegment {
    start: number;
    samples: Float32Array;
  }

  /** sherpa-onnx's voice activity detector (node_modules/sherpa-onnx-node/vad.js). */
  export class Vad {
    constructor(config: VadConfig, bufferSizeInSeconds: number);
    /** As given to the constructor. */
    readonly config: VadConfig;
    acceptWaveform(samples: Float32Array): void;
    isEmpty(): boolean;
    isDetected(): boolean;
    pop(): void;
    clear(): void;
    front(enableExternalBuffer?: boolean): SpeechSegment;
    reset(): void;
    flush(): void;
  }

  /** An offline recognizer's settings, as lib/engines/sherpa-onnx.ts builds them for a NeMo transducer. */
  export interface OfflineRecognizerConfig {
    featConfig: { sampleRate: number; featureDim: number };
    modelConfig: {
      transducer: { encoder: string; decoder: string; joiner: string };
      tokens: string;
      modelType: string;
      numThreads: number;
      provider: string;
      debug: number;
    };
  }

  /** One utterance to decode (node_modules/sherpa-onnx-node/non-streaming-asr.js). */
  export class OfflineStream {
    acceptWaveform(waveform: { samples: Float32Array; sampleRate: number }): void;
  }

  /** sherpa-onnx's offline (whole-utterance) recognizer. createAsync rejects when a file is missing or unreadable. */
  export class OfflineRecognizer {
    static createAsync(config: OfflineRecognizerConfig): Promise<OfflineRecognizer>;
    createStream(): OfflineStream;
    decodeAsync(stream: OfflineStream): Promise<{ text?: string }>;
  }

  /**
   * A speech denoiser's settings, as lib/benchmark/sherpa-denoise.ts builds them (the noise-removal measurement, #75):
   * one of GTCRN, DPDFNet (attenuationLimitDb as DeepFilterNet's --atten-lim-db; 0, the default, is no limit) or
   * VoxLock, which keeps one person's voice: the loudest 3 s of voiceSample (a WAV), or without one of the input's first 15 s.
   */
  export interface OfflineSpeechDenoiserConfig {
    model: {
      gtcrn?: { model: string };
      dpdfnet?: { model: string; attenuationLimitDb?: number };
      voxlock?: { enrollModel: string; chunkModel: string; voiceSample?: string };
      numThreads: number;
      provider?: string;
      debug: number;
    };
  }

  /** sherpa-onnx's offline denoiser (node_modules/sherpa-onnx-node/non-streaming-speech-denoiser.js); run() is synchronous. */
  export class OfflineSpeechDenoiser {
    constructor(config: OfflineSpeechDenoiserConfig);
    /** The model's own rate; run() returns audio at it. */
    readonly sampleRate: number;
    run(audio: { samples: Float32Array; sampleRate: number }): { samples: Float32Array; sampleRate: number };
  }
}
