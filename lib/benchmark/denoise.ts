// The noise-removal measurement (#75): does cleaning the audio before transcription lower the word error rate? It
// builds the benchmark suite's robustness inputs (its four conditions on its 25 clips), one condition the suite lacks
// (another person talking, the noise a meeting room mostly has) and the 100 clean clips; cleans every file with each
// cleaner; transcribes every version; and checks the plan's gate G75: noise WER down by a third with clean WER
// unchanged, and some gain with the other voice. The cleaners: DeepFilterNet 3 through its own command-line build (Rust,
// ONNX through tract; measured on 2026-12-17, it fails G75), and sherpa-onnx's denoisers through sherpa-onnx-node, the
// runtime the app already ships (lib/benchmark/sherpa-denoise.ts): DPDFNet, GTCRN and VoxLock, which keeps one person's
// voice and removes the others. Nothing in the app uses this; scripts/denoise-bench.ts runs it.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { download } from '../models.ts';
import { decodeWav, encodeWav } from '../wav.ts';
import { corpusWer } from './metrics.ts';
import { medianPitch, withVoice } from './audio.ts';
import { audioSeconds, selectClips } from './dataset.ts';
import { CONDITIONS, STAGES } from './suite.ts';
import { describeMachine } from './machine.ts';
import type { Clip } from './dataset.ts';
import type { MachineInfo } from './machine.ts';

/** The other person's level under the speech, as the plan asks: 10 dB quieter. */
export const VOICE_SNR_DB = 10;
/** Two voices whose median pitches are this far apart (20 %, about three semitones) are taken for two people. */
export const OTHER_PITCH = 1.2;

export type InputCondition = { id: string; label: string };
/** What the models hear before cleaning: the 100 clips as they are, then five conditions on 25 of them. */
export const INPUT_CONDITIONS: InputCondition[] = [
  { id: 'clean', label: 'clean' },
  ...CONDITIONS.map(({ id, label }) => ({ id, label })),
  { id: 'voice10', label: `another person talking, ${VOICE_SNR_DB} dB quieter` },
];

/**
 * One cleaning. DeepFilterNet 3's own build (no engine, as the runs of 2026-12-17 saved it) takes deep-filter's
 * arguments. sherpa-onnx's take a denoiser, the model of SHERPA_DENOISERS it runs, DPDFNet's attenuation limit and,
 * for VoxLock, where the voice to keep comes from: the clip itself (its loudest 3 s of the first 15 s), or the clean
 * recording of the same clip, which stands in for a speaker's calibration (#78) and is optimistic: the same sentence.
 */
export type DeepFilterVariant = { id: string; label: string; engine?: 'deep-filter'; args: string[] };
export type SherpaVariant = {
  id: string; label: string; engine: 'sherpa-onnx'; denoiser: 'gtcrn' | 'dpdfnet' | 'voxlock'; model: string; attenuationLimitDb?: number; voiceSample?: 'clean';
};
export type Variant = DeepFilterVariant | SherpaVariant;
export const isSherpa = (v: Variant): v is SherpaVariant => v.engine === 'sherpa-onnx';
export const VARIANTS: Variant[] = [
  { id: 'dfn3', label: 'DeepFilterNet 3', args: [] },
  { id: 'dfn3-12db', label: 'DeepFilterNet 3, at most 12 dB less', args: ['--atten-lim-db', '12'] },
  { id: 'dpdfnet8', label: 'DPDFNet-8', engine: 'sherpa-onnx', denoiser: 'dpdfnet', model: 'dpdfnet8' },
  { id: 'dpdfnet8-12db', label: 'DPDFNet-8, at most 12 dB less', engine: 'sherpa-onnx', denoiser: 'dpdfnet', model: 'dpdfnet8', attenuationLimitDb: 12 },
  { id: 'gtcrn', label: 'GTCRN', engine: 'sherpa-onnx', denoiser: 'gtcrn', model: 'gtcrn-simple' },
  { id: 'voxlock', label: 'VoxLock, the voice from the clip', engine: 'sherpa-onnx', denoiser: 'voxlock', model: 'voxlock-int8' },
  { id: 'voxlock-cal', label: 'VoxLock, the voice from a clean recording', engine: 'sherpa-onnx', denoiser: 'voxlock', model: 'voxlock-int8', voiceSample: 'clean' },
];
/** The audio folders of a measurement: before (`input`), then one per variant. */
export const versions = (variants: Variant[] = VARIANTS) => ['input', ...variants.map((v) => v.id)];

export type InputClip = { file: string; ref: string; seconds: number; voices?: string[] };
export type Inputs = { schema: 1; dataset: string; conditions: (InputCondition & { clips: InputClip[] })[] };

const writeJson = (file: string, data: unknown) => fs.writeFileSync(file, `${JSON.stringify(data, null, 1)}\n`);
export const audioDir = (dir: string, version: string, condition: string) => path.join(dir, 'audio', version, condition);

/**
 * The other person for each target: clips of other sentences from `pool`, read by a voice pitched at least 20 % higher
 * or lower (so another person: FLEURS names no speakers), taken in order from a starting point spread over the pool,
 * until they last as long as the target. Without such a voice, any other sentence.
 */
export function pickVoices(targets: Clip[], pool: Clip[], pitch: (clip: Clip) => number | null): Clip[][] {
  return targets.map((target, i) => {
    const own = pitch(target);
    const start = Math.floor((i * pool.length) / Math.max(1, targets.length));
    const other = (c: Clip) => c.ref !== target.ref && (c.id === undefined || c.id !== target.id);
    const apart = (c: Clip) => {
      const p = pitch(c);
      return own !== null && p !== null && Math.max(p, own) / Math.min(p, own) >= OTHER_PITCH;
    };
    for (const fits of [(c: Clip) => other(c) && apart(c), other]) {
      const picked: Clip[] = [];
      for (let k = 0; k < pool.length && audioSeconds(picked) < target.seconds; k++) {
        const c = pool[(start + k) % pool.length];
        if (fits(c)) picked.push(c);
      }
      if (picked.length) return picked;
    }
    return [];
  });
}

/**
 * Writes the inputs into <dir>/audio/input/<condition>/ as 16 kHz WAVs, and <dir>/inputs.json: the 100 clean clips of
 * the suite's accuracy stage, and its 25 robustness clips under each condition. Files already there are kept (a run
 * resumes), so the same clips give the same files; each is written under a temporary name and renamed when whole, so a
 * stopped export leaves no half file. load(clip) gives a clip's samples, pitch(clip) its voice's pitch. The other
 * voices come from the clips outside the robustness selection (with every clip selected there is none: an error).
 */
export function exportInputs({ clips, load, dir, sizes = {}, pitch, dataset = 'FLEURS Romanian test (google/fleurs ro_ro, CC-BY-4.0)', log = () => {} }: {
  clips: Clip[]; load: (clip: Clip) => Float32Array; dir: string; sizes?: { accuracy?: number; robustness?: number };
  pitch?: (clip: Clip) => number | null; dataset?: string; log?: (line: string) => void;
}): Inputs {
  const accuracy = selectClips(clips, sizes.accuracy ?? STAGES.accuracy.full);
  const robust = selectClips(accuracy, sizes.robustness ?? STAGES.robustness.full);
  const chosen = new Set(accuracy.map((c) => c.file));
  const conditioned = new Set(robust.map((c) => c.file));
  const pitches = new Map<string, number | null>();
  const pitchOf = pitch ?? ((c: Clip) => {
    if (!pitches.has(c.file)) pitches.set(c.file, medianPitch(load(c)));
    return pitches.get(c.file) as number | null;
  });
  const voices = pickVoices(robust, clips.filter((c) => !conditioned.has(c.file)), pitchOf);
  const voiceless = robust.filter((_, i) => !voices[i].length);
  if (voiceless.length) throw new Error(`No other voice for ${voiceless.map((c) => c.file).join(', ')}: no clip outside the ${robust.length} robustness clips reads another sentence`);
  const make: Record<string, (clip: Clip, i: number) => Float32Array> = {
    clean: (c) => load(c),
    ...Object.fromEntries(CONDITIONS.map((cond) => [cond.id, (c: Clip) => cond.apply(load(c))])),
    voice10: (c, i) => withVoice(load(c), voices[i].map(load), VOICE_SNR_DB),
  };
  const inputs: Inputs = { schema: 1, dataset, conditions: [] };
  let written = 0;
  for (const cond of INPUT_CONDITIONS) {
    const set = cond.id === 'clean' ? accuracy : robust;
    const folder = audioDir(dir, 'input', cond.id);
    fs.mkdirSync(folder, { recursive: true });
    set.forEach((clip, i) => {
      const file = path.join(folder, clip.file);
      if (fs.existsSync(file)) return;
      fs.writeFileSync(`${file}.part`, encodeWav(make[cond.id](clip, i)));
      fs.renameSync(`${file}.part`, file); // whole, or not there
      written++;
    });
    inputs.conditions.push({
      ...cond,
      clips: set.map((c, i) => ({ file: c.file, ref: c.ref, seconds: c.seconds, ...(cond.id === 'voice10' ? { voices: voices[i].map((v) => v.file) } : {}) })),
    });
  }
  writeJson(path.join(dir, 'inputs.json'), inputs);
  log(`Inputs: ${inputs.conditions.map((c) => `${c.id} ${c.clips.length}`).join(', ')} (${written} files written, the rest were there)`);
  return inputs;
}

// ---------- DeepFilterNet's command-line build ----------

/** The release the measurement runs, a build per computer, each checked against its SHA-256 before it runs. */
export const DEEP_FILTER = {
  version: '0.5.6',
  release: 'https://github.com/Rikorose/DeepFilterNet/releases/download/v0.5.6/',
  builds: {
    'darwin-arm64': { asset: 'deep-filter-0.5.6-aarch64-apple-darwin', sha256: '4601e7f4e4c03e59a4c5b5000216ef3add3e808799cfccd95e14e83ea4611081' },
    'darwin-x64': { asset: 'deep-filter-0.5.6-x86_64-apple-darwin', sha256: 'd3be84003acb7c23e738ad7f70a158ec779a8d233a82e7fa3e717d112eb5b50f' },
    'win32-x64': { asset: 'deep-filter-0.5.6-x86_64-pc-windows-msvc.exe', sha256: '75e11fa16445f560cb6b021521ddb89e89270d13b83089705d98776f58fd7915' },
    'linux-x64': { asset: 'deep-filter-0.5.6-x86_64-unknown-linux-musl', sha256: '70775e251eee44c0f2451a1e833326cf8bcbbe304d3e7cd12851e6fce72ef7da' },
    'linux-arm64': { asset: 'deep-filter-0.5.6-aarch64-unknown-linux-gnu', sha256: '14e02a1c0028f3ca0bdf83b62b3336e56ba0556894ef295a95e8573f06557166' },
  } as Record<string, { asset: string; sha256: string }>,
};

export const deepFilterBuild = (platform: string = process.platform, arch: string = process.arch) => DEEP_FILTER.builds[`${platform}-${arch}`] ?? null;
const sha256 = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/**
 * The deep-filter program for this computer, in `dir` (the models folder): downloaded from DeepFilterNet's release the
 * first time, and run only if its SHA-256 is the one above. fetchTo(url, file) downloads (a test stands one in).
 */
export async function ensureDeepFilter(dir: string, { platform = process.platform, arch = process.arch, fetchTo = download }: {
  platform?: string; arch?: string; fetchTo?: (url: string, file: string) => Promise<void>;
} = {}) {
  const build = deepFilterBuild(platform, arch);
  if (!build) throw new Error(`DeepFilterNet ${DEEP_FILTER.version} has no build for ${platform}-${arch}; pass your own with --deep-filter`);
  const bin = path.join(dir, `deep-filter-${DEEP_FILTER.version}${platform === 'win32' ? '.exe' : ''}`);
  if (fs.existsSync(bin) && sha256(bin) === build.sha256) return bin;
  fs.rmSync(bin, { force: true });
  await fetchTo(DEEP_FILTER.release + build.asset, bin);
  const got = sha256(bin);
  if (got !== build.sha256) {
    fs.rmSync(bin, { force: true });
    throw new Error(`${build.asset} does not match its SHA-256 (got ${got}); not running it`);
  }
  fs.chmodSync(bin, 0o755);
  return bin;
}

/** deep-filter's command line: the delay compensated (the output lines up with the input), its timings logged (-v). */
export const deepFilterArgs = (variant: Variant, outDir: string, files: string[]) => ['--compensate-delay', '-v', ...('args' in variant ? variant.args : []), '-o', outDir, ...files];

// ---------- sherpa-onnx's denoisers ----------

/**
 * The models sherpa-onnx publishes for its denoisers (its speech-enhancement-models release), each checked against its
 * SHA-256 before it runs; an archive is unpacked beside itself. files: what sherpa-denoise.ts is given, by role.
 */
export const SHERPA_DENOISERS = {
  release: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/speech-enhancement-models/',
  models: {
    'gtcrn-simple': { asset: 'gtcrn_simple.onnx', mb: 0.5, sha256: 'e77603ac0c23dac3227dd2d7135b3a585cbee2679048aecfa886657d3ae1b534', files: { model: 'gtcrn_simple.onnx' } },
    dpdfnet8: { asset: 'dpdfnet8.onnx', mb: 15, sha256: '2751c1f5a4e849d23a07c675b4c838158b249b42152f10cc318522dd339134f0', files: { model: 'dpdfnet8.onnx' } },
    'voxlock-int8': {
      asset: 'sherpa-onnx-voxlock-int8.tar.bz2', mb: 73, sha256: 'bcb947f9e8676d3e963f6048b0088505c84f0843bfdc88cb26dde3264d81570b',
      files: { enroll: 'sherpa-onnx-voxlock-int8/enroll.onnx', chunk: 'sherpa-onnx-voxlock-int8/chunk_int8.onnx' },
    },
  } as Record<string, { asset: string; mb: number; sha256: string; files: Record<string, string> }>,
};

/** Unpacks a .tar.bz2 into a folder (tar is on macOS, Linux and Windows 10 and later). */
export function untar(archive: string, into: string) {
  const r = spawnSync('tar', ['-xjf', archive, '-C', into], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`Unpacking ${path.basename(archive)} failed: ${r.error?.message ?? r.stderr}`);
}

/**
 * The files of one of sherpa-onnx's denoiser models, in <dir>/denoisers/ (dir: the models folder), by role: downloaded
 * the first time and used only if its SHA-256 is the one above, an archive unpacked when its files are missing.
 * fetchTo(url, file) downloads and unpack(archive, folder) unpacks (a test stands them in).
 */
export async function ensureSherpaModel(dir: string, key: string, { fetchTo = download, unpack = untar }: {
  fetchTo?: (url: string, file: string) => Promise<void>; unpack?: (archive: string, into: string) => void;
} = {}): Promise<Record<string, string>> {
  const model = SHERPA_DENOISERS.models[key];
  if (!model) throw new Error(`No denoiser model "${key}": the models are ${Object.keys(SHERPA_DENOISERS.models).join(', ')}`);
  const folder = path.join(dir, 'denoisers');
  fs.mkdirSync(folder, { recursive: true });
  const asset = path.join(folder, model.asset);
  if (!fs.existsSync(asset) || sha256(asset) !== model.sha256) {
    fs.rmSync(asset, { force: true });
    await fetchTo(SHERPA_DENOISERS.release + model.asset, asset);
    const got = sha256(asset);
    if (got !== model.sha256) {
      fs.rmSync(asset, { force: true });
      throw new Error(`${model.asset} does not match its SHA-256 (got ${got}); not running it`);
    }
  }
  const files = Object.fromEntries(Object.entries(model.files).map(([role, f]) => [role, path.join(folder, f)]));
  if (model.asset.endsWith('.tar.bz2') && Object.values(files).some((f) => !fs.existsSync(f))) unpack(asset, folder);
  const missing = Object.values(files).filter((f) => !fs.existsSync(f));
  if (missing.length) throw new Error(`${model.asset} has no ${missing.map((f) => path.relative(folder, f)).join(', ')}`);
  return files;
}

/** The program cleanInputs runs for sherpa-onnx's denoisers. */
export const SHERPA_DENOISE = fileURLToPath(new URL('./sherpa-denoise.ts', import.meta.url));

/**
 * A sherpa-onnx variant's command line for sherpa-denoise.ts (run by Node): the files of its model (ensureSherpaModel's),
 * DPDFNet's limit, and for VoxLock's voice from a clean recording the folder of the clean clips (`cleanDir`).
 */
export function sherpaArgs(variant: SherpaVariant, model: Record<string, string>, cleanDir: string, outDir: string, files: string[]) {
  return [
    SHERPA_DENOISE, '--denoiser', variant.denoiser,
    ...(variant.denoiser === 'voxlock' ? ['--enroll', model.enroll, '--chunk', model.chunk] : ['--model', model.model]),
    ...(variant.attenuationLimitDb !== undefined ? ['--atten-lim-db', String(variant.attenuationLimitDb)] : []),
    ...(variant.voiceSample === 'clean' ? ['--voice-samples', cleanDir] : []),
    '-o', outDir, ...files,
  ];
}

/** Runs a program, resolving with everything it printed once its output is closed (not at exit, which can come before the last lines); rejects with the end of it if it fails. */
export function runProgram(bin: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('error', reject);
    child.on('close', (code, signal) => (code === 0 ? resolve(out) : reject(new Error(`${path.basename(bin)} exited with ${code ?? signal}:\n${out.slice(-1500)}`))));
  });
}

/** How long deep-filter took per file, from its log: "Enhanced audio file <f> in 0.91 (RTF: 0.1438)". */
export function parseTimings(log: string) {
  return [...log.matchAll(/Enhanced audio file (.+?) in ([\d.]+) \(RTF: ([\d.eE+-]+)\)/g)].map(([, file, sec, rtf]) => ({ file, seconds: Number(sec), audioSec: Number(sec) / Number(rtf) }));
}

/**
 * The files of one condition in groups whose paths fit on one command line: at most maxChars characters of paths each
 * (Windows allows 32,767 for the whole line), every file once, in order, at least one per group.
 */
export function batches(files: string[], maxChars = 8000): string[][] {
  const out: string[][] = [];
  let size = Infinity;
  for (const f of files) {
    if (size + f.length + 1 > maxChars) {
      out.push([]);
      size = 0;
    }
    (out.at(-1) as string[]).push(f);
    size += f.length + 1;
  }
  return out;
}

/** A variant's cleaning: files, the audio they hold and the time its program spent on them (its model load left out). */
export type CleanStat = { files: number; audioSec: number; computeSec: number };
export type CleanStats = Record<string, CleanStat>;

/**
 * Cleans every input with each variant into <dir>/audio/<variant>/<condition>/, `jobs` processes at a time (one per
 * variant, condition and batch of paths, so each loads its model once): deep-filter (`bin`) for DeepFilterNet's own
 * build, sherpa-denoise.ts through Node (`node`) for sherpa-onnx's, with the model files ensureSherpaModel gave, by model
 * (`sherpaModels`). A program writes into a temporary folder, and a file moves into place only after the process ended
 * well, so a stopped run leaves no half file to be taken as cleaned; a temporary folder left by one is removed. Files
 * already cleaned are kept; the timings add up in <dir>/clean.json. run(bin, args) runs the program (a test stands one
 * in); maxChars bounds a batch's paths.
 */
export async function cleanInputs({ dir, inputs, bin = '', variants = VARIANTS, sherpaModels = {}, node = process.execPath, jobs = 2, run = runProgram, maxChars = 8000, log = () => {} }: {
  dir: string; inputs: Inputs; bin?: string; variants?: Variant[]; sherpaModels?: Record<string, Record<string, string>>; node?: string; jobs?: number;
  run?: (bin: string, args: string[]) => Promise<string>; maxChars?: number; log?: (line: string) => void;
}): Promise<CleanStats> {
  const statsFile = path.join(dir, 'clean.json');
  const stats: CleanStats = fs.existsSync(statsFile) ? JSON.parse(fs.readFileSync(statsFile, 'utf8')) : {};
  const unready = variants.filter((v) => isSherpa(v) && !sherpaModels[v.model]).map((v) => v.id);
  if (unready.length) throw new Error(`No model files for ${unready.join(', ')}: ensureSherpaModel first`);
  const tasks: (() => Promise<void>)[] = [];
  for (const variant of variants) {
    for (const cond of inputs.conditions) {
      const outDir = audioDir(dir, variant.id, cond.id);
      fs.mkdirSync(outDir, { recursive: true });
      for (const stale of fs.readdirSync(outDir).filter((f) => f.startsWith('.part-'))) fs.rmSync(path.join(outDir, stale), { recursive: true, force: true });
      const files = cond.clips.filter((c) => !fs.existsSync(path.join(outDir, c.file))).map((c) => path.join(audioDir(dir, 'input', cond.id), c.file));
      batches(files, maxChars).forEach((batch, b) => tasks.push(async () => {
        const todo = batch.map((f) => path.basename(f));
        const tmp = path.join(outDir, `.part-${process.pid}-${b}`);
        fs.mkdirSync(tmp, { recursive: true });
        const t0 = Date.now();
        const program = isSherpa(variant) ? 'sherpa-denoise' : 'deep-filter';
        const output = isSherpa(variant)
          ? await run(node, sherpaArgs(variant, sherpaModels[variant.model] ?? {}, audioDir(dir, 'input', 'clean'), tmp, batch))
          : await run(bin, deepFilterArgs(variant, tmp, batch));
        const missing = todo.filter((f) => !fs.existsSync(path.join(tmp, f)));
        if (missing.length) throw new Error(`${program} wrote ${todo.length - missing.length} of ${todo.length} files for ${variant.id}/${cond.id}:\n${output.slice(-1500)}`);
        for (const f of todo) fs.renameSync(path.join(tmp, f), path.join(outDir, f));
        fs.rmSync(tmp, { recursive: true, force: true });
        const timings = parseTimings(output);
        const s = (stats[variant.id] ??= { files: 0, audioSec: 0, computeSec: 0 });
        s.files += todo.length;
        s.audioSec += timings.length ? timings.reduce((n, t) => n + t.audioSec, 0) : audioSeconds(cond.clips.filter((c) => todo.includes(c.file)));
        s.computeSec += timings.length ? timings.reduce((n, t) => n + t.seconds, 0) : (Date.now() - t0) / 1000;
        writeJson(statsFile, stats);
        log(`  ${variant.id}/${cond.id}: ${todo.length} files in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
      }));
    }
  }
  const queue = [...tasks];
  await Promise.all(Array.from({ length: Math.max(1, Math.min(jobs, queue.length)) }, async () => {
    while (queue.length) await (queue.shift() as () => Promise<void>)();
  }));
  return stats;
}

// ---------- transcribing and scoring ----------

/** What a model wrote for one file, and which audio it heard: the file's SHA-256 (first 16 hex digits). */
export type Hyp = { hyp: string; ms: number; audio?: string };
export const audioHash = (buf: Buffer) => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
/** A model's transcripts: version → condition → file → what it wrote. */
export type Transcripts = Record<string, Record<string, Record<string, Hyp>>>;

/**
 * Transcribes every file of every version, skipping those `done` has a transcript of for the same audio (a run resumes;
 * a file made again is transcribed again), and calls save(done) every 25 files and at the end. transcribe(samples) is
 * the model, one sentence at a time with no prompt.
 */
export async function transcribeAll({ dir, inputs, transcribe, variants = VARIANTS, done = {}, save = () => {}, log = () => {} }: {
  dir: string; inputs: Inputs; transcribe: (samples: Float32Array) => Promise<Hyp>; variants?: Variant[]; done?: Transcripts;
  save?: (t: Transcripts) => void; log?: (line: string) => void;
}): Promise<Transcripts> {
  let count = 0;
  for (const version of versions(variants)) {
    for (const cond of inputs.conditions) {
      const into = ((done[version] ??= {})[cond.id] ??= {});
      let redone = 0;
      for (const clip of cond.clips) {
        const file = path.join(audioDir(dir, version, cond.id), clip.file);
        if (!fs.existsSync(file)) throw new Error(`${path.relative(dir, file)} is missing: run the clean step first`);
        const buf = fs.readFileSync(file);
        const audio = audioHash(buf);
        if (into[clip.file]?.audio === audio) continue;
        into[clip.file] = { ...await transcribe(decodeWav(buf).samples), audio };
        redone++;
        if (++count % 25 === 0) save(done);
      }
      if (redone) log(`  ${version}/${cond.id}: ${redone} clips`);
    }
  }
  save(done);
  return done;
}

export type Score = { clips: number; wer: number; werStrict: number; empty: number; msPerClip: number };
/** Scores per version and condition; `clean25` is the clean clips the conditions were made from, their baseline. */
export type Scores = Record<string, Record<string, Score>>;

/** Corpus WER of each version under each condition (diacritics ignored, as the suite's robustness stage), from whatever was transcribed. */
export function scoreTranscripts(inputs: Inputs, transcripts: Transcripts): Scores {
  const robust = inputs.conditions.find((c) => c.id !== 'clean')?.clips.map((c) => c.file) ?? [];
  const clean = inputs.conditions.find((c) => c.id === 'clean');
  const sets = [...inputs.conditions, ...(clean ? [{ id: 'clean25', clips: clean.clips.filter((c) => robust.includes(c.file)) }] : [])];
  const scores: Scores = {};
  for (const [version, byCondition] of Object.entries(transcripts)) {
    scores[version] = {};
    for (const set of sets) {
      const hyps = byCondition[set.id === 'clean25' ? 'clean' : set.id] ?? {};
      const scored = set.clips.filter((c) => c.file in hyps);
      if (!scored.length) continue;
      const pairs = scored.map((c) => ({ ref: c.ref, hyp: hyps[c.file].hyp }));
      scores[version][set.id] = {
        clips: scored.length,
        wer: corpusWer(pairs, { diacritics: false }).wer,
        werStrict: corpusWer(pairs, { diacritics: true }).wer,
        empty: pairs.filter((p) => !p.hyp).length,
        msPerClip: Math.round(scored.reduce((n, c) => n + hyps[c.file].ms, 0) / scored.length),
      };
    }
  }
  return scores;
}

// ---------- gate G75 ----------

/** The plan's gate: noise at 10 dB down by a third, the clean clips within half a point, the other voice lower at all. */
export const GATE = { noise: 'noise10', noiseCut: 1 / 3, clean: 'clean', cleanSlack: 0.5, voice: 'voice10' };

export type ModelScores = { id: string; label: string; error?: string; scores?: Scores };
export type Check = { before: number; after: number; ok: boolean };
export type ModelVerdict = { id: string; label: string; noise: Check & { cut: number }; clean: Check & { change: number }; voice: Check & { cut: number } };
export type VariantVerdict = { variant: string; label: string; pass: boolean; models: ModelVerdict[] };
export type Gate = { pass: boolean; variant: string | null; variants: VariantVerdict[]; complete: boolean };

/**
 * Gate G75 per variant: it passes when every model measured passes all three checks; the gate passes when a variant
 * does. complete: every model has every number (an unfinished run cannot pass).
 */
export function judgeGate(models: ModelScores[], variants: Variant[] = VARIANTS): Gate {
  const measured = models.filter((m) => m.scores);
  const ids = [GATE.noise, GATE.clean, GATE.voice];
  const complete = measured.length > 0 && measured.length === models.length
    && measured.every((m) => versions(variants).every((v) => ids.every((c) => (m.scores as Scores)[v]?.[c])));
  const verdicts = variants.map((variant) => {
    const rows = measured.map((m) => {
      const s = m.scores as Scores;
      const pair = (cond: string) => ({ before: s.input?.[cond]?.wer ?? NaN, after: s[variant.id]?.[cond]?.wer ?? NaN });
      const noise = pair(GATE.noise);
      const clean = pair(GATE.clean);
      const voice = pair(GATE.voice);
      const cut = (p: { before: number; after: number }) => (p.before > 0 ? (p.before - p.after) / p.before : 0);
      return {
        id: m.id, label: m.label,
        noise: { ...noise, cut: cut(noise), ok: cut(noise) >= GATE.noiseCut - 1e-9 },
        clean: { ...clean, change: clean.after - clean.before, ok: clean.after - clean.before <= GATE.cleanSlack + 1e-9 },
        voice: { ...voice, cut: cut(voice), ok: voice.after < voice.before },
      };
    });
    return { variant: variant.id, label: variant.label, pass: complete && rows.length > 0 && rows.every((r) => r.noise.ok && r.clean.ok && r.voice.ok), models: rows };
  });
  const passed = verdicts.find((v) => v.pass);
  return { pass: Boolean(passed), variant: passed?.variant ?? null, variants: verdicts, complete };
}

// ---------- the report ----------

/** What cleaned the audio: the variants; deep-filter's release and build, and sherpa-onnx-node's version, when a variant ran them. */
export type Cleaning = { variants: Variant[]; deepFilter?: { version: string; build: string }; sherpaOnnx?: string | null };
export type DenoiseResult = {
  schema: 2; name: string; startedAt: string; finishedAt?: string; machine: MachineInfo;
  cleaning: Cleaning; inputs: Inputs; clean: CleanStats; models: ModelScores[]; gate: Gate;
};
/** A run saved before sherpa-onnx's denoisers were measured (2026-12-17): DeepFilterNet's variants alone, under deepFilter. */
export type DenoiseResultV1 = Omit<DenoiseResult, 'schema' | 'cleaning'> & { schema: 1; deepFilter: { version: string; build: string; variants: Variant[] } };

/** A saved result in today's shape: a run of 2026-12-17 (schema 1) reads as one whose cleaning was deep-filter's alone. */
export function upgradeResult(r: DenoiseResult | DenoiseResultV1): DenoiseResult {
  if (r.schema === 2) return r;
  const { deepFilter: { variants, ...deepFilter }, schema: _, ...rest } = r;
  return { ...rest, schema: 2, cleaning: { variants, deepFilter } };
}

const pct = (x: number | undefined, d = 1) => (x === undefined || Number.isNaN(x) ? '—' : `${x.toFixed(d)} %`);
const signed = (x: number, d = 1) => `${x > 0 ? '+' : x < 0 ? '−' : '±'}${Math.abs(x).toFixed(d)}`;
const mark = (ok: boolean) => (ok ? '✔' : '✖');

/** The measurement's report.md: the gate first, then each model's error rates before and after, then how it was measured. */
export function renderDenoiseReport(result: DenoiseResult | DenoiseResultV1) {
  const r = upgradeResult(result);
  const variants = r.cleaning.variants;
  const filters = variants.filter((v) => !isSherpa(v));
  const sherpa = variants.filter(isSherpa);
  const vs = versions(variants);
  const lines: string[] = [];
  lines.push(`# Noise removal before transcription (#75): ${r.name}`, '');
  lines.push(`Measured on ${r.startedAt.slice(0, 10)} with Live Transcriber ${r.machine.app.version} (${r.machine.app.commit ?? '?'}${r.machine.app.dirty ? ', uncommitted changes' : ''}).`);
  lines.push('', `**Computer:** ${describeMachine(r.machine)}; Node ${r.machine.node}.`);
  if (filters.length) lines.push(`**Cleaning:** DeepFilterNet 3 through its own command-line build, deep-filter ${r.cleaning.deepFilter?.version ?? '?'} (${r.cleaning.deepFilter?.build ?? '?'}), delay compensated.`);
  if (sherpa.length) {
    const assets = [...new Set(sherpa.map((v) => SHERPA_DENOISERS.models[v.model]?.asset ?? v.model))];
    lines.push(`${filters.length ? 'And' : '**Cleaning:**'} sherpa-onnx's denoisers through sherpa-onnx-node ${r.cleaning.sherpaOnnx ?? '?'}, the runtime the app already ships for its voice detector, on one thread of the CPU: ${assets.join(', ')} from its speech-enhancement-models release.`);
  }
  for (const v of variants) {
    const s = r.clean[v.id];
    if (s?.computeSec) lines.push(`- ${v.label}: ${s.files} files, ${(s.audioSec / 60).toFixed(1)} min of audio in ${s.computeSec.toFixed(1)} s: ${(s.audioSec / s.computeSec).toFixed(0)}× real time in one ${isSherpa(v) ? 'sherpa-onnx process on one thread' : 'deep-filter process'} (${((1000 * s.computeSec) / s.audioSec).toFixed(0)} ms per second of audio; its model load not counted).`);
  }

  const g = r.gate;
  lines.push('', `## Gate G75: ${g.pass ? `PASS (${variants.find((v) => v.id === g.variant)?.label})` : g.complete ? 'FAIL' : 'not reached (the run is unfinished)'}`, '');
  lines.push(`Passes when, for every model, noise at 10 dB SNR loses at least a third of its word error rate, the ${r.inputs.conditions.find((c) => c.id === 'clean')?.clips.length ?? 0} clean clips rise by at most ${GATE.cleanSlack} points, and another person talking gets some gain. Word error rate with diacritics ignored, as the benchmark suite's robustness stage.`, '');
  if (!g.variants.some((v) => v.models.length)) lines.push('No model has been scored yet.', '');
  for (const v of g.variants.filter((x) => x.models.length)) {
    lines.push(`**${v.label}: ${v.pass ? 'pass' : g.complete ? 'fail' : 'not judged yet'}**`, '');
    for (const m of v.models) {
      lines.push(`- ${m.label}: noise at 10 dB ${pct(m.noise.before)} → ${pct(m.noise.after)} (${signed(-100 * m.noise.cut, 0)} %, needs −33 %) ${mark(m.noise.ok)}; clean ${pct(m.clean.before, 2)} → ${pct(m.clean.after, 2)} (${signed(m.clean.change, 2)} points, at most +${GATE.cleanSlack}) ${mark(m.clean.ok)}; another person ${pct(m.voice.before)} → ${pct(m.voice.after)} (${signed(-100 * m.voice.cut, 0)} %) ${mark(m.voice.ok)}`);
    }
    lines.push('');
  }

  lines.push('## Word error rate per condition', '');
  lines.push(`Diacritics ignored; the change against the same files before cleaning in brackets. Each condition is applied to the same ${r.inputs.conditions.find((c) => c.id !== 'clean')?.clips.length ?? 25} clips, whose clean rate is the "clean, the same clips" row.`);
  const rows = [
    { id: 'clean', label: 'clean' },
    { id: 'clean25', label: 'clean, the same clips as below' },
    ...r.inputs.conditions.filter((c) => c.id !== 'clean'),
  ];
  for (const m of r.models) {
    lines.push('', `### ${m.label}`, '');
    if (m.error || !m.scores) {
      lines.push(`Could not run: ${m.error ?? 'no transcripts'}`);
      continue;
    }
    const s = m.scores;
    lines.push(`| Condition | Clips | Before | ${variants.map((v) => v.label).join(' | ')} |`);
    lines.push(`|---|---|---|${variants.map(() => '---').join('|')}|`);
    for (const row of rows) {
      const before = s.input?.[row.id];
      if (!before) continue;
      const after = variants.map((v) => s[v.id]?.[row.id]).map((a) => (a ? `${pct(a.wer, 2)} (${signed(a.wer - before.wer, 2)})${a.empty ? `, ${a.empty} empty` : ''}` : '—'));
      lines.push(`| ${row.label} | ${before.clips} | ${pct(before.wer, 2)}${before.empty ? `, ${before.empty} empty` : ''} | ${after.join(' | ')} |`);
    }
    const clean = vs.map((v) => s[v]?.clean).filter(Boolean) as Score[];
    if (clean.length === vs.length) lines.push('', `With diacritics, clean: ${vs.map((v, i) => `${v === 'input' ? 'before' : variants[i - 1].label} ${pct(clean[i].werStrict, 2)}`).join(', ')}.`);
  }

  lines.push('', '## How it was measured', '');
  const count = (id: string) => r.inputs.conditions.find((c) => id === 'clean' ? c.id === 'clean' : c.id !== 'clean')?.clips.length ?? 0;
  lines.push(`- **Audio:** ${r.inputs.dataset}. The ${count('clean')} clips of the benchmark suite's accuracy stage as they are, and its ${count('robust')} robustness clips under each condition: white noise at 20 and 10 dB SNR, a quiet speaker (−20 dB), a mic across the room, and, new here, another person talking 10 dB under the speech (other FLEURS sentences, read by a voice pitched at least 20 % apart, repeated to cover the clip). Written as 16 kHz 16-bit WAVs; the models transcribe the same files before and after.`);
  const cleaning: string[] = [];
  if (filters.length) cleaning.push(`every file through deep-filter as a whole, which resamples to DeepFilterNet's 48 kHz and back. ${filters.map((v) => `${v.label}: \`${['deep-filter', ...deepFilterArgs(v, '<out>', ['<files>'])].filter((a) => a !== '-v').join(' ')}\``).join('; ')}.`);
  if (sherpa.length) {
    const command = (v: SherpaVariant) => {
      const files = Object.fromEntries(Object.entries(SHERPA_DENOISERS.models[v.model]?.files ?? {}).map(([role, f]) => [role, path.basename(f)]));
      return ['sherpa-denoise', ...sherpaArgs(v, files, '<clean clips>', '<out>', ['<files>']).slice(1)].join(' ');
    };
    cleaning.push(`${filters.length ? 'Through' : 'every file through'} sherpa-onnx (\`lib/benchmark/sherpa-denoise.ts\`), each file as a whole at the models' own 16 kHz. ${sherpa.map((v) => `${v.label}: \`${command(v)}\``).join('; ')}.`);
    if (sherpa.some((v) => v.denoiser === 'voxlock')) cleaning.push('VoxLock keeps the voice of a 3 s sample and removes the others: the loudest 3 s of the clip\'s first 15 s, or with `--voice-samples` of its clean recording. That stands in for a speaker\'s calibration and is its best case: the same sentence, the same recording.');
  }
  lines.push(`- **Cleaning:** ${cleaning.join(' ')}`);
  lines.push('- **Transcribing:** each file as one sentence through the app\'s own Transcriber, no prompt, as the benchmark suite does.');
  lines.push(`- **If it passes:** a setting, off by default, that cleans each finished sentence before the final pass. Never before voice detection: the voice detector, the crosstalk gate and the speaker profiles of #78 keep hearing the raw audio, so no calibration has to be redone. Its delay must be measured in the live path, and the stress tier's delay checks must still pass.${sherpa.some((v) => v.denoiser === 'voxlock') ? ' VoxLock would take the voice to keep from the mic\'s speaker profile: its calibration recording.' : ''}`);
  return `${lines.join('\n')}\n`;
}
