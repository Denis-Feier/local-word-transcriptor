// The speech models the app can switch between (lib/models.ts MODELS), one shape per engine. Phase 1 of
// docs/typescript-migration.md: written from the catalogue as it is.

/** The six runtimes; lib/transcriber.ts builds one engine per kind. */
export type EngineKind = 'whisper.cpp' | 'transcribe.cpp' | 'python-nemo' | 'sherpa-onnx' | 'apple-speech' | 'elevenlabs';

/** The Model menu's two groups (#28): 'recommended' first, then 'other', each in ranking order. */
export type Tier = 'recommended' | 'other';

/** One file of a model made of several (the NeMo models): downloaded into the model's folder. */
export interface ModelFile {
  file: string;
  /** Its size, for the progress bar. */
  mb: number;
  url: string;
}

/** A Hugging Face Whisper fine-tune: downloaded, converted to whisper.cpp's format and quantized once (lib/convert-whisper.ts). */
export interface WhisperConvert {
  repo: string;
  revision: string;
  /** whisper-quantize's type, e.g. 'q8_0'; without it the f16 conversion is kept. */
  quantize?: string;
}

/**
 * A NeMo Parakeet TDT checkpoint (.nemo): downloaded, converted to transcribe.cpp's GGUF and quantized to Q8_0 once
 * (lib/convert-parakeet.ts); only the result is kept. The rest is what the GGUF says about the model (general.*).
 */
export interface ParakeetConvert {
  /** The .nemo, at a fixed revision. */
  url: string;
  /** Its SHA-256: the download is checked against it before it is converted. */
  sha256: string;
  /** Its size, for the progress bar. */
  mb: number;
  /** The Hugging Face repository (general.repo_url). */
  repo: string;
  name: string;
  /** stt.variant, e.g. 'tdt-0.6b-transcribepsy2'. */
  variant: string;
  version: string;
  sizeLabel: string;
  author: string;
  organization: string;
  /** SPDX id, name and link. */
  license: string;
  licenseName: string;
  licenseLink: string;
  languages: string[];
}

/** What python/nemo_server.py is started with. */
export interface NemoSpec {
  /** The .nemo file inside the model's folder. */
  model: string;
  /** A language model (.nemo) for the ctc-lm decoder. */
  lm?: string;
  decoder: 'ctc-lm' | 'ctc' | 'rnnt';
  /**
   * The language to tell a multilingual model that takes one (`--lang`, NeMo's `target_lang`), e.g. 'ro' for Nemotron
   * unified; Romanian-only models take none.
   */
  lang?: string;
}

/** The ONNX files of a NeMo transducer exported for sherpa-onnx, inside the model's folder. */
export interface SherpaSpec {
  encoder: string;
  decoder: string;
  joiner: string;
  tokens: string;
  /** sherpa-onnx's name for the model family. */
  modelType: 'nemo_transducer';
}

/** The Apple speech helper's module and preset (native/apple-speech). */
export interface AppleSpec {
  module: string;
  /** 'long' when omitted. */
  preset?: string;
}

export interface ElevenLabsSpec {
  modelId: string;
}

/** What every entry of MODELS has; the per-engine shapes below say which optional fields are present. */
export interface ModelBase {
  id: string;
  label: string;
  tier: Tier;
  /** One line on why the model is where it is in the ranking. */
  reason: string;
  engine: EngineKind;
  /** On disk, as people read it ('1.1 GB'); 'cloud' or '~ macOS' when nothing is downloaded. */
  size: string;
  notes: string;
  /** A single file in the models folder: modelPath() is MODELS_DIR/file. */
  file?: string;
  /** A folder in the models folder, for models made of several files: modelPath() is MODELS_DIR/dir. */
  dir?: string;
  /** Downloaded as it is into `file`. */
  url?: string;
  files?: ModelFile[];
  convert?: WhisperConvert;
  parakeet?: ParakeetConvert;
  nemo?: NemoSpec;
  sherpa?: SherpaSpec;
  /** Needs python/.venv (set up by npm run setup). */
  python?: boolean;
  apple?: AppleSpec;
  elevenlabs?: ElevenLabsSpec;
  /** The audio leaves the computer; offered only with an API key. */
  cloud?: boolean;
  /** What the download is when it differs from `size` (converted locally). */
  downloadSize?: string;
  /** Too slow for live use on Docker's CPU: the menu says so. */
  dockerSlow?: boolean;
  /**
   * The model gets no previous-text prompt: it made the readerbench Whisper invent words, and Qwen3-ASR would get it in
   * its system message, which the benchmark does not measure.
   */
  noPrompt?: boolean;
}

/** A GGUF file run in-process by transcribe.cpp; downloaded (`url`) or converted locally from a .nemo (`parakeet`). */
export interface TranscribeCppModel extends ModelBase {
  engine: 'transcribe.cpp';
  file: string;
}

/** A ggml file run by whisper-server; downloaded (`url`) or converted locally (`convert`). */
export interface WhisperCppModel extends ModelBase {
  engine: 'whisper.cpp';
  file: string;
}

/** NVIDIA NeMo files in a folder, run by python/nemo_server.py. */
export interface PythonNemoModel extends ModelBase {
  engine: 'python-nemo';
  dir: string;
  files: ModelFile[];
  nemo: NemoSpec;
  python: true;
}

/** ONNX files in a folder, run in-process by sherpa-onnx on the CPU. */
export interface SherpaOnnxModel extends ModelBase {
  engine: 'sherpa-onnx';
  dir: string;
  files: ModelFile[];
  sherpa: SherpaSpec;
}

/** Apple's on-device recognizer, run by a helper compiled into `file` (macOS 26, from source only). */
export interface AppleSpeechModel extends ModelBase {
  engine: 'apple-speech';
  file: string;
  apple: AppleSpec;
}

/** ElevenLabs' realtime speech-to-text in the cloud: nothing to download. */
export interface ElevenLabsModel extends ModelBase {
  engine: 'elevenlabs';
  cloud: true;
  elevenlabs: ElevenLabsSpec;
}

export type Model = TranscribeCppModel | WhisperCppModel | PythonNemoModel | SherpaOnnxModel | AppleSpeechModel | ElevenLabsModel;

/** Download progress, 0..1. */
export type OnProgress = (fraction: number) => void;
