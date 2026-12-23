// The noise-removal measurement of #75 (lib/benchmark/denoise.ts): the benchmark's noisy inputs, another person talking
// and the 100 clean clips, cleaned by each cleaner (DeepFilterNet 3's own build; sherpa-onnx's DPDFNet, GTCRN and
// VoxLock), transcribed before and after, and judged by gate G75. It ships nothing; it answers whether a noise-removal
// setting is worth building.
//
//   npm run benchmark:denoise                                Canary and Parakeet Ultra, every cleaner, every step
//   npm run benchmark:denoise -- --label mac-m5              name this computer in the results
//   npm run benchmark:denoise -- --models canary-1b-v2       one model
//   npm run benchmark:denoise -- --variants voxlock,voxlock-cal   some cleaners (the ids of VARIANTS)
//   npm run benchmark:denoise -- --name 2026-12-17_14-00_mac-m5   resume a run: its clips, files and transcripts are kept
//   npm run benchmark:denoise -- --steps export,clean        only make and clean the audio, no model
//   npm run benchmark:denoise -- --deep-filter ~/bin/deep-filter   a DeepFilterNet build of your own
//   npm run benchmark:denoise -- --report benchmarks/denoise/<name>   rewrite report.md from results.json
//
// Options: --clips N / --robust N (100 / 25 clips, the benchmark suite's; a resumed run keeps its own), --jobs N
// (cleaning processes at a time, one thread each).
// DeepFilterNet's own build (deep-filter 0.5.6, ~30 MB) and sherpa-onnx's denoiser models (~90 MB in all) are downloaded
// into models/ the first time and checked against their SHA-256. Results: benchmarks/denoise/<name>/report.md,
// results.json, inputs.json, clean.json and models/<id>.json (the transcripts); the audio stays in its audio/ folder,
// which git ignores. Nothing in it is private: FLEURS is open.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config, MODELS_DIR, ROOT } from '../lib/config.ts';
import { findModel, isInstalled } from '../lib/models.ts';
import { Transcriber } from '../lib/transcriber.ts';
import { resultToText } from '../lib/text.ts';
import { decodeWav } from '../lib/wav.ts';
import { machineInfo } from '../lib/benchmark/machine.ts';
import { ensureDataset, loadClips, clipSamples, FLEURS_DIR } from '../lib/benchmark/dataset.ts';
import { STAGES } from '../lib/benchmark/suite.ts';
import {
  DEEP_FILTER, VARIANTS, audioDir, cleanInputs, deepFilterBuild, ensureDeepFilter, ensureSherpaModel, exportInputs, isSherpa, judgeGate, renderDenoiseReport, scoreTranscripts,
  transcribeAll,
} from '../lib/benchmark/denoise.ts';
import type { DenoiseResult, DenoiseResultV1, Inputs, ModelScores, Transcripts, Variant } from '../lib/benchmark/denoise.ts';
import type { Model } from '../types/model.ts';

export const STEPS = ['export', 'clean', 'score'] as const;
export type Step = (typeof STEPS)[number];
/** The command line as the measurement understands it (parseArgs). */
export type Opts = {
  models: string[]; steps: Step[]; variants: Variant[]; name: string | undefined; label: string | undefined; deepFilter: string | undefined;
  jobs: number; report: string | undefined; sizes: { accuracy: number; robustness: number }; sizesGiven: ('accuracy' | 'robustness')[];
};

/** The two models gate G75 is judged on: the default and the recommended second (docs/models.md). */
export const GATE_MODELS = ['canary-1b-v2', 'parakeet-ultra'];
const OUT = path.join(ROOT, 'benchmarks', 'denoise');

/** The command line; exported for the tests. */
export function parseArgs(argv: string[]): Opts {
  const option = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const int = (name: string, fallback: number, min: number, max: number) => {
    const v = option(name);
    if (v === undefined) return fallback;
    const n = Math.floor(Number(v));
    if (!Number.isFinite(n)) throw new Error(`${name} needs a number, got "${v}"`);
    return Math.max(min, Math.min(max, n));
  };
  const list = (name: string) => option(name)?.split(',').map((s) => s.trim()).filter(Boolean);
  const steps = list('--steps') ?? [...STEPS];
  const unknown = steps.filter((s) => !(STEPS as readonly string[]).includes(s));
  if (unknown.length) throw new Error(`Unknown step "${unknown.join(', ')}": the steps are ${STEPS.join(', ')}`);
  const variants = list('--variants') ?? VARIANTS.map((v) => v.id);
  const strange = variants.filter((id) => !VARIANTS.some((v) => v.id === id));
  if (strange.length) throw new Error(`Unknown cleaner "${strange.join(', ')}": the cleaners are ${VARIANTS.map((v) => v.id).join(', ')}`);
  return {
    models: list('--models') ?? GATE_MODELS,
    steps: STEPS.filter((s) => steps.includes(s)), // always in their order
    variants: VARIANTS.filter((v) => variants.includes(v.id)), // in theirs too
    name: option('--name'),
    label: option('--label')?.replace(/[^\w.-]+/g, '-').slice(0, 40),
    deepFilter: option('--deep-filter'),
    jobs: int('--jobs', Math.max(1, Math.min(4, os.availableParallelism() - 1)), 1, 16),
    report: option('--report'),
    sizes: { accuracy: int('--clips', STAGES.accuracy.full, 5, 883), robustness: int('--robust', STAGES.robustness.full, 3, 883) },
    sizesGiven: [...(option('--clips') !== undefined ? ['accuracy' as const] : []), ...(option('--robust') !== undefined ? ['robustness' as const] : [])],
  };
}

/**
 * The clip counts of a run: a new run's are the ones asked for; a run resumed (its inputs.json exists) keeps its own,
 * since its audio and every model's transcripts are of those clips, and asking it for others is an error.
 */
export function runSizes(existing: Inputs | null, opts: Pick<Opts, 'sizes' | 'sizesGiven'>): Opts['sizes'] {
  if (!existing) return opts.sizes;
  const had = {
    accuracy: existing.conditions.find((c) => c.id === 'clean')?.clips.length ?? 0,
    robustness: existing.conditions.find((c) => c.id !== 'clean')?.clips.length ?? 0,
  };
  const differ = opts.sizesGiven.filter((k) => opts.sizes[k] !== had[k]);
  if (differ.length) {
    throw new Error(`This run was made with --clips ${had.accuracy} --robust ${had.robustness}; for other sizes start a new run (leave out --name)`);
  }
  return had;
}

const stamp = () => new Date().toISOString().slice(0, 16).replace('T', '_').replace(':', '-');
const writeJson = (file: string, data: unknown) => fs.writeFileSync(file, `${JSON.stringify(data, null, 1)}\n`);
const readJson = <T>(file: string, fallback: T): T => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback);

/** One model through every version of every input, through the app's own Transcriber; its transcripts in models/<id>.json. */
async function scoreModel(transcriber: Transcriber, model: Model, out: string, inputs: Inputs, variants: Variant[]): Promise<ModelScores> {
  const file = path.join(out, 'models', `${model.id}.json`);
  const done = readJson<Transcripts>(file, {});
  console.log(`\n${model.label}:`);
  await transcriber.select(model.id);
  if (transcriber.state !== 'ready') return { id: model.id, label: model.label, error: transcriber.message };
  const transcribe = async (samples: Float32Array) => {
    const r = await transcriber.transcribe(samples, { prompt: '', fallback: true }); // independent sentences: no prompt
    return { hyp: resultToText(r), ms: Math.round(r.ms) };
  };
  const warm = decodeWav(fs.readFileSync(path.join(audioDir(out, 'input', 'clean'), inputs.conditions[0].clips[0].file))).samples;
  for (let i = 0; i < 3; i++) await transcribe(warm); // shaders and caches, not measured
  const transcripts = await transcribeAll({ dir: out, inputs, transcribe, variants, done, save: (t) => writeJson(file, t), log: (l) => console.log(l) });
  return { id: model.id, label: model.label, scores: scoreTranscripts(inputs, transcripts) };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.report) {
    const result = readJson<DenoiseResult | DenoiseResultV1 | null>(path.join(opts.report, 'results.json'), null);
    if (!result) throw new Error(`${opts.report} has no results.json`);
    fs.writeFileSync(path.join(opts.report, 'report.md'), renderDenoiseReport(result));
    console.log(`Report: ${path.relative(ROOT, path.join(opts.report, 'report.md'))}`);
    return;
  }

  // 1. The models (only for the score step): local ones, installed. The cloud model would bill and upload every clip.
  const models = opts.steps.includes('score') ? opts.models.map((id) => findModel(id) ?? (console.error(`Unknown model "${id}". See: npm run setup -- --list`), process.exit(1))) : [];
  const missing = models.filter((m) => m.cloud || !isInstalled(m));
  if (missing.length) {
    console.error(`Not installed, or a cloud model: ${missing.map((m) => m.id).join(', ')} (npm run setup -- <id>)`);
    process.exit(1);
  }

  // 2. The run folder and its inputs.
  await ensureDataset(FLEURS_DIR);
  const clips = loadClips(FLEURS_DIR);
  const name = opts.name ?? `${stamp()}_${opts.label ?? os.platform()}`;
  const out = path.join(OUT, name);
  fs.mkdirSync(path.join(out, 'models'), { recursive: true });
  const saved = readJson<DenoiseResult | DenoiseResultV1 | null>(path.join(out, 'results.json'), null);
  const startedAt = saved?.startedAt ?? new Date().toISOString();
  console.log(`Noise-removal measurement ${name}: ${opts.steps.join(', ')}${models.length ? ` with ${models.map((m) => m.label).join(', ')}` : ''}; cleaners ${opts.variants.map((v) => v.id).join(', ')}`);
  let inputs = readJson<Inputs | null>(path.join(out, 'inputs.json'), null);
  const sizes = runSizes(inputs, opts);
  if (opts.steps.includes('export') || !inputs) {
    inputs = exportInputs({ clips, load: (c) => clipSamples(c, FLEURS_DIR), dir: out, sizes, log: (l) => console.log(l) });
  }

  // 3. Clean them: deep-filter for DeepFilterNet's variants, sherpa-onnx's models for the rest.
  const cleaning = opts.steps.includes('clean');
  const filters = opts.variants.some((v) => !isSherpa(v));
  const bin = opts.deepFilter ?? (cleaning && filters ? await ensureDeepFilter(MODELS_DIR) : '');
  const sherpaModels: Record<string, Record<string, string>> = {};
  if (cleaning) {
    for (const key of new Set(opts.variants.filter(isSherpa).map((v) => v.model))) sherpaModels[key] = await ensureSherpaModel(MODELS_DIR, key);
    console.log(`Cleaning with ${[filters && path.basename(bin), Object.keys(sherpaModels).length && `sherpa-onnx (${Object.keys(sherpaModels).join(', ')})`].filter(Boolean).join(' and ')}, ${opts.jobs} at a time:`);
    await cleanInputs({ dir: out, inputs, bin, variants: opts.variants, sherpaModels, jobs: opts.jobs, log: (l) => console.log(l) });
  }
  const clean = readJson(path.join(out, 'clean.json'), {});

  // 4. Transcribe before and after, score, judge.
  const previous = saved?.models ?? [];
  const scored: ModelScores[] = [];
  if (models.length) {
    const transcriber = new Transcriber(config);
    try {
      for (const model of models) scored.push(await scoreModel(transcriber, model, out, inputs, opts.variants));
    } finally {
      await transcriber.shutdown();
    }
  }
  const results = [...previous.filter((p) => !scored.some((s) => s.id === p.id)), ...scored];
  const build = opts.deepFilter ? `your own build: ${opts.deepFilter}` : deepFilterBuild()?.asset ?? '?';
  const machine = await machineInfo();
  const result: DenoiseResult = {
    schema: 2, name, startedAt, finishedAt: new Date().toISOString(), machine,
    cleaning: {
      variants: opts.variants,
      ...(filters ? { deepFilter: { version: DEEP_FILTER.version, build } } : {}),
      ...(opts.variants.some(isSherpa) ? { sherpaOnnx: machine.runtimes['sherpa-onnx-node'] } : {}),
    },
    inputs, clean, models: results, gate: judgeGate(results, opts.variants),
  };
  writeJson(path.join(out, 'results.json'), result);
  fs.writeFileSync(path.join(out, 'report.md'), renderDenoiseReport(result));

  const g = result.gate;
  console.log(`\nGate G75: ${g.pass ? `PASS with ${g.variant}` : g.complete ? 'FAIL' : 'not reached (no model scored every version yet)'}`);
  for (const v of g.variants) {
    for (const m of v.models) {
      console.log(`  ${v.variant} ${m.id}: noise 10 dB ${m.noise.before.toFixed(1)} → ${m.noise.after.toFixed(1)} %, clean ${m.clean.before.toFixed(2)} → ${m.clean.after.toFixed(2)} %, other voice ${m.voice.before.toFixed(1)} → ${m.voice.after.toFixed(1)} %`);
    }
  }
  console.log(`\nResults: ${path.relative(ROOT, out)}/  (report.md, results.json, models/)\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(ROOT, 'scripts', 'denoise-bench.ts')) {
  main().then(() => process.exit(0), (err) => {
    console.error(`✖ ${err.message}`);
    process.exit(1);
  });
}
