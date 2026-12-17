// A speaker's calibration from a recording (#78, phase 0): which speech-detection settings suit this person, and
// whether they beat the room's. Nothing leaves the computer; the report is written beside the recording.
//
//   npm run calibrate -- --script [--mixed]                print the read-aloud script (about 3 minutes)
//   npm run calibrate -- transcripts/2026-12-18_15-00-00.wav
//   npm run calibrate -- rec.wav --marks rec.marks.json    marks by hand (JSON, or Audacity labels as .txt)
//   npm run calibrate -- rec.wav --mixed                   the script with part 3 (mixed and English sentences)
//   npm run calibrate -- rec.wav --model canary-1b-v2 --models parakeet-tdt-0.6b-v3   transcribe; compare others
//   npm run calibrate -- rec.wav --no-model                the counts alone, no transcription
//
// The recording must be 16 kHz mono 16-bit WAV (what "Save audio" in the page writes), one person on their own mic.
// Without --marks the script's items are found in it (rec.marks.json and rec.marks.txt are written beside it, to check
// or correct over the waveform in Audacity and pass back with --marks); when some look wrong (a sentence skipped, split
// or read twice), it stops there, before calibrating. Every model named is checked first, and a model process still
// running when the script ends is killed. The report: rec.calibration.md and .json.
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../lib/config.ts';
import { applyTuning, sanitizeTuning } from '../lib/tuning.ts';
import { findModel, isInstalled } from '../lib/models.ts';
import { Transcriber } from '../lib/transcriber.ts';
import { SileroDetector, VadPool } from '../lib/vad.ts';
import { decodeWav } from '../lib/wav.ts';
import { resultToText } from '../lib/text.ts';
import { autoMarks, calibrate, corpusWer, parseMarks, renderReport, toLabels, toldLanguage, transcribeLines } from '../lib/calibrate.ts';
import type { Transcribe } from '../lib/calibrate.ts';
import type { TranscribeCppEngine } from '../lib/engines/transcribe-cpp.ts';
import { calibrationScript, printableScript } from '../lib/calibration-script.ts';
import type { Mark } from '../types/calibration.ts';
import type { Settings } from '../types/config.ts';

const args = process.argv.slice(2);
const option = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const flag = (name: string) => args.includes(name);
const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};
const mixed = flag('--mixed');

if (flag('--script')) {
  process.stdout.write(printableScript({ mixed }));
  process.exit(0);
}

const withValue = new Set(['--marks', '--model', '--models']);
const file = args.find((a, i) => !a.startsWith('--') && !withValue.has(args[i - 1] ?? ''));
if (!file) fail('Usage: npm run calibrate -- <recording.wav> [--marks marks.json] [--mixed] [--model id | --no-model] [--models id1,id2]\n       npm run calibrate -- --script [--mixed]');
const recording = file as string;
const { sampleRate, samples } = decodeWav(fs.readFileSync(recording));
if (sampleRate !== 16000) fail(`Expected 16 kHz audio, got ${sampleRate} Hz. Convert with: afconvert -f WAVE -d LEI16@16000 -c 1 in.wav out.wav`);
const base = path.join(path.dirname(recording), path.basename(recording, path.extname(recording)));
const name = path.basename(recording);
const shown = (f: string) => (path.relative(process.cwd(), f).startsWith('..') ? f : path.relative(process.cwd(), f));

// 1. The room's settings: the defaults, with the Settings panel's changes (.settings.json), as the app uses them.
let saved: Settings = {};
try {
  saved = JSON.parse(fs.readFileSync(config.settingsFile, 'utf8'));
} catch { /* no settings saved yet */ }
applyTuning(config, sanitizeTuning(saved.tuning));
const defaults = { vadThreshold: config.vad.sileroThreshold, silenceMs: config.vad.silenceMs, minSpeechMs: config.vad.minSpeechMs };
if (!fs.existsSync(config.vad.sileroModel)) fail(`Calibration needs the Silero voice detector (${config.vad.sileroModel}). Run: npm run setup`);

// 2. The models, all checked before anything is written or run: the one that transcribes, and the others to compare.
const usable = (id: string, named: boolean) => {
  const model = findModel(id) ?? fail(`Unknown model "${id}".`);
  // The cloud model only when named, as in npm run compare: it sends the recording away and costs money (TESTING.md §2).
  if (model.cloud && !named) fail(`The model in use is ${model.label}, which would send the recording to ElevenLabs. Name a local model with --model (or --model ${model.id} to send it), or use --no-model.`);
  if (!isInstalled(model)) fail(model.cloud ? `${model.label} needs ELEVENLABS_API_KEY (see .env.example).` : `${model.label} is not downloaded. Run: npm run setup -- ${model.id} (or calibrate with --no-model)`);
  return model;
};
const model = flag('--no-model') ? null : usable(option('--model') ?? process.env.MODEL ?? saved.model ?? config.defaultModel, Boolean(option('--model')));
const modelId = model?.id ?? null;
const others = [...new Set((option('--models')?.split(',') ?? []).filter((id) => id && id !== modelId))].map((id) => usable(id, true).id);

// 3. Where each item of the script is.
const script = calibrationScript({ mixed: true }); // every id; the marks say which parts were recorded
let marks: Mark[];
const marksFile = option('--marks');
if (marksFile) {
  marks = parseMarks(fs.readFileSync(marksFile, 'utf8'), script);
} else {
  let found;
  try {
    found = autoMarks(samples, calibrationScript({ mixed }));
  } catch (err) {
    fail(`${name}: ${(err as Error).message}`);
  }
  const { marks: auto, gapSec, problems } = found as ReturnType<typeof autoMarks>;
  marks = auto;
  fs.writeFileSync(`${base}.marks.json`, `${JSON.stringify(marks, null, 2)}\n`);
  fs.writeFileSync(`${base}.marks.txt`, toLabels(marks));
  const sentences = marks.filter((m) => m.kind !== 'silence' && m.kind !== 'free').length;
  console.log(`\n${name}: found ${sentences} sentences and the free talk (items told apart by ${gapSec.toFixed(1)} s of quiet).`);
  console.log(`Marks: ${shown(`${base}.marks.json`)} (and .marks.txt for Audacity: File → Import → Labels).`);
  if (problems.length) {
    // Calibrating on marks that put a sentence on the wrong audio would score the wrong text: check them first.
    fail(`\nThe marks need a check before calibrating:\n${problems.map((p) => `- ${p}`).join('\n')}\n`
      + `Open the recording in Audacity, import ${shown(`${base}.marks.txt`)} (File → Import → Labels), correct the labels, `
      + `export them (File → Export → Export Labels), and run again with --marks <labels.txt>. Marks that are right as they are: --marks ${shown(`${base}.marks.json`)}.`);
  }
}

const pool = new VadPool({ maxIdle: 0 });
const detector = (threshold: number) => new SileroDetector({ model: config.vad.sileroModel, threshold, pool });

// 4. The model: one at a time, told one language at a time (a second load only for the language part, and only for a
// model that is told the language). A model process left running when the script ends is killed.
let transcriber: Transcriber | null = null;
let current: { id: string; language: string } | null = null;
process.on('exit', () => transcriber?.kill());
async function load(id: string, language: string) {
  if (current?.id === id && current.language === language && transcriber) return transcriber;
  await transcriber?.shutdown();
  transcriber = new Transcriber({ ...config, language });
  transcriber.on('state', ({ state, message }) => state === 'loading' && console.log(`  ${message}`));
  await transcriber.select(id);
  if (transcriber.state !== 'ready') fail(`${id} did not load: ${transcriber.status().message}`);
  current = { id, language };
  return transcriber;
}
// Finals as the session asks for them (whisper.cpp may retry at higher temperatures); no prompt: each sentence alone.
const transcribeWith = (id: string): Transcribe => async ({ samples: clip }, language) => resultToText(await (await load(id, language)).transcribe(clip, { fallback: true }));

// 5. The calibration (the model loaded first: whether it is told the language, transcribe.cpp knows once it is loaded).
console.log(`\nCalibrating ${name}: ${(samples.length / 16000).toFixed(0)} s, room settings: threshold ${defaults.vadThreshold}, pause ${defaults.silenceMs} ms, shortest speech ${defaults.minSpeechMs} ms${modelId ? `, model ${modelId}` : ''}`);
let languageHint = false;
if (model) {
  const loaded = await load(model.id, 'ro');
  languageHint = toldLanguage(model, (loaded.engine as unknown as TranscribeCppEngine | null)?.model?.capabilities?.languages ?? []);
}
const started = Date.now();
const result = await calibrate(samples, marks, {
  defaults,
  detector,
  transcribe: modelId ? transcribeWith(modelId) : null,
  model: modelId,
  languageHint,
  preRollMs: config.vad.preRollMs,
  maxSegmentSec: config.vad.maxSegmentSec,
  log: (line) => console.log(`  ${line}`),
});
console.log(`  Done in ${((Date.now() - started) / 1000).toFixed(1)} s.`);

// 6. Report only: the other models' WER on the read sentences with the picked settings (the room runs one model).
const modelCheck: string[] = [];
for (const id of others) {
  const wer = corpusWer(marks.filter((m) => m.kind === 'read'), await transcribeLines(samples, result.pick.lines, marks, transcribeWith(id)));
  modelCheck.push(`| ${id} | ${(100 * wer).toFixed(1)} % |`);
}
await (transcriber as Transcriber | null)?.shutdown();

let report = renderReport(result, { name });
if (modelCheck.length) {
  report += ['## Other models (report only: the room runs one model)', '', '| Model | WER, read sentences, picked settings |', '|---|---|',
    `| ${modelId} | ${result.pick.wer === null ? '–' : `${(100 * result.pick.wer).toFixed(1)} %`} |`, ...modelCheck, ''].join('\n');
}
fs.writeFileSync(`${base}.calibration.md`, report);
const slim = (p: typeof result.pick) => ({ ...p, lines: p.lines.length });
fs.writeFileSync(`${base}.calibration.json`, `${JSON.stringify({ ...result, defaults: { ...result.defaults }, grid: result.grid.map(slim), shortlist: result.shortlist.map(slim) }, null, 2)}\n`);
console.log(`\n${result.notes.map((n) => `- ${n}`).join('\n')}\n\nReport: ${shown(`${base}.calibration.md`)}\n`);
process.exit(0);
