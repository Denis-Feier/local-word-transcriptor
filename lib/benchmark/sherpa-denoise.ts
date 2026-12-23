// sherpa-onnx's speech denoisers as a program for the noise-removal measurement (#75, lib/benchmark/denoise.ts): GTCRN,
// DPDFNet and VoxLock, through sherpa-onnx-node, the runtime the app already ships for its voice detector, so a setting
// built on one of them would need no new native code on macOS or Windows. It takes the command line deep-filter takes
// (`-o <folder> <files>` at the end) and prints the same "Enhanced audio file <f> in <s> (RTF: <x>)" line per file, so
// cleanInputs runs either the same way, one process per batch, and reads the timings with parseTimings.
//
//   node lib/benchmark/sherpa-denoise.ts --denoiser gtcrn --model gtcrn_simple.onnx -o out a.wav b.wav
//   node lib/benchmark/sherpa-denoise.ts --denoiser dpdfnet --model dpdfnet8.onnx --atten-lim-db 12 -o out a.wav
//   node lib/benchmark/sherpa-denoise.ts --denoiser voxlock --enroll enroll.onnx --chunk chunk_int8.onnx [--voice-samples <folder>] -o out a.wav
//
// One thread, as a live setting would run it. VoxLock keeps one person's voice: with --voice-samples, the file of the
// same name in that folder (its loudest 3 s) is the voice to keep, so each file gets a denoiser of its own, and the one
// before it is collected first: its native memory (~35 MB for VoxLock) is freed only when V8 collects its handle, which
// on its own V8 did too late (12 files: 983 MB against 577 MB collected; four processes of the 70-file batch ran a 16 GB
// computer out of memory). Without, it takes the loudest 3 s of the input's first 15 s. A model's load is not timed
// (deep-filter's is not either).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import v8 from 'node:v8';
import vm from 'node:vm';
import { decodeWav, encodeWav, SAMPLE_RATE } from '../wav.ts';
import type { OfflineSpeechDenoiserConfig } from 'sherpa-onnx-node';

const require = createRequire(import.meta.url);

export const DENOISERS = ['gtcrn', 'dpdfnet', 'voxlock'] as const;
export type Denoiser = (typeof DENOISERS)[number];
/** The command line as the program understands it. */
export type SherpaOpts = {
  denoiser: Denoiser; model?: string; enroll?: string; chunk?: string; attenLimDb?: number; voiceSamples?: string; out: string; files: string[];
};
/** What the program needs of a denoiser: sherpa-onnx's OfflineSpeechDenoiser, or a test's stand-in. */
export type DenoiserLike = { run(audio: { samples: Float32Array; sampleRate: number }): { samples: Float32Array; sampleRate: number } };

export function parseSherpaArgs(argv: string[]): SherpaOpts {
  const o = argv.indexOf('-o');
  if (o < 0 || o + 1 >= argv.length) throw new Error('Give the output folder and the files: -o <folder> <files>');
  const option = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 && i < o ? argv[i + 1] : undefined;
  };
  const denoiser = option('--denoiser') as Denoiser;
  if (!DENOISERS.includes(denoiser)) throw new Error(`--denoiser is one of ${DENOISERS.join(', ')}, got "${denoiser ?? ''}"`);
  const opts: SherpaOpts = { denoiser, out: argv[o + 1], files: argv.slice(o + 2) };
  const [model, enroll, chunk, voiceSamples, limit] = ['--model', '--enroll', '--chunk', '--voice-samples', '--atten-lim-db'].map(option);
  if (denoiser === 'voxlock') {
    if (!enroll || !chunk) throw new Error('VoxLock needs --enroll and --chunk');
    Object.assign(opts, { enroll, chunk }, voiceSamples ? { voiceSamples } : {});
  } else {
    if (!model) throw new Error(`${denoiser} needs --model`);
    opts.model = model;
  }
  if (limit !== undefined) {
    if (denoiser !== 'dpdfnet') throw new Error('--atten-lim-db is DPDFNet\'s alone');
    opts.attenLimDb = Number(limit);
    if (!(opts.attenLimDb >= 0 && opts.attenLimDb <= 100)) throw new Error(`--atten-lim-db is 0 to 100, got "${limit}"`);
  }
  return opts;
}

/** sherpa-onnx's settings for these options: one thread on the CPU; voiceSample is VoxLock's voice to keep (a WAV). */
export function denoiserConfig(opts: SherpaOpts, voiceSample?: string): OfflineSpeechDenoiserConfig {
  const model: OfflineSpeechDenoiserConfig['model'] = { numThreads: 1, provider: 'cpu', debug: 0 };
  if (opts.denoiser === 'gtcrn') model.gtcrn = { model: opts.model as string };
  if (opts.denoiser === 'dpdfnet') model.dpdfnet = { model: opts.model as string, ...(opts.attenLimDb !== undefined ? { attenuationLimitDb: opts.attenLimDb } : {}) };
  if (opts.denoiser === 'voxlock') model.voxlock = { enrollModel: opts.enroll as string, chunkModel: opts.chunk as string, ...(voiceSample ? { voiceSample } : {}) };
  return { model };
}

/**
 * Cleans each file into opts.out under its own name, as 16 kHz WAVs, and returns one timing line per file. make(config)
 * gives a denoiser (sherpa-onnx's, or a test's stand-in): one for every file, or one per file when each has its own voice
 * sample, the one before it dropped and collect()ed first, and a turn of the event loop let go by (sherpa-onnx frees a
 * collected handle's memory from a callback that runs after the collection's turn). A denoiser whose audio comes back
 * at another rate is refused: the models transcribe 16 kHz.
 */
export async function denoiseFiles(opts: SherpaOpts, make: (config: OfflineSpeechDenoiserConfig) => DenoiserLike, log: (line: string) => void = console.log, collect: () => void = exposeGc()) {
  fs.mkdirSync(opts.out, { recursive: true });
  let shared: DenoiserLike | null = null;
  const lines: string[] = [];
  const turn = () => new Promise((resolve) => setImmediate(resolve));
  for (const [i, file] of opts.files.entries()) {
    const sample = opts.voiceSamples ? path.join(opts.voiceSamples, path.basename(file)) : undefined;
    if (sample && !fs.existsSync(sample)) throw new Error(`No voice sample for ${path.basename(file)} in ${opts.voiceSamples}`);
    if (sample && i > 0) {
      collect(); // the last file's denoiser, out of reach now
      await turn();
    }
    const denoiser = sample ? make(denoiserConfig(opts, sample)) : (shared ??= make(denoiserConfig(opts)));
    const { samples, sampleRate } = decodeWav(fs.readFileSync(file));
    const t0 = performance.now();
    const out = denoiser.run({ samples, sampleRate });
    const seconds = Math.max(1e-9, (performance.now() - t0) / 1000); // never 0: the audio's length is read back as seconds / RTF
    if (out.sampleRate !== SAMPLE_RATE) throw new Error(`${opts.denoiser} gave ${out.sampleRate} Hz audio for ${path.basename(file)}; the measurement needs ${SAMPLE_RATE} Hz`);
    fs.writeFileSync(path.join(opts.out, path.basename(file)), encodeWav(out.samples));
    const audioSec = samples.length / sampleRate;
    const line = `Enhanced audio file ${file} in ${seconds.toFixed(9)} (RTF: ${(seconds / audioSec).toPrecision(9)})`; // deep-filter's line, finer
    lines.push(line);
    log(line);
  }
  return lines;
}

/** Node's gc(), turned on just long enough to get it, as lib/vad.ts does for its detectors; a no-op where it cannot be had. */
export function exposeGc(): () => void {
  if (typeof globalThis.gc === 'function') return globalThis.gc;
  try {
    v8.setFlagsFromString('--expose-gc');
    return vm.runInNewContext('gc');
  } catch {
    return () => {};
  } finally {
    v8.setFlagsFromString('--no-expose-gc');
  }
}

/** sherpa-onnx's own denoiser. */
export function sherpaDenoiser(config: OfflineSpeechDenoiserConfig): DenoiserLike {
  const { OfflineSpeechDenoiser } = require('sherpa-onnx-node') as typeof import('sherpa-onnx-node');
  return new OfflineSpeechDenoiser(config);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  denoiseFiles(parseSherpaArgs(process.argv.slice(2)), sherpaDenoiser).catch((err) => {
    console.error(`✖ ${err.message}`);
    process.exit(1);
  });
}
