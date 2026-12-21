// A speaker's calibration (#78, phase 0): which speech-detection settings suit one person on their own mic, measured
// on a recording of the read-aloud script (lib/calibration-script.ts). It measures the mic's noise and the person's
// level, pace and pauses; runs the voice detector once per threshold; replays every threshold's speech flags through
// the app's own Segmenter at every pause and shortest speech in the grid, counting sentences cut in two, sentences
// merged, sentences and short replies missed, and lines with no speech under them; transcribes the room's settings and
// the best few with the model and scores them with lib/wer.ts; and recommends settings only where they beat the room's.
//
// `npm run calibrate` (scripts/calibrate.ts) runs it on a WAV, and the app's POST /calibrate (server.ts) on the reading
// screens' recording, with progress and a way to stop it. Nothing here opens a mic, stores audio or reads a profile;
// the recording stays where it is.
import { Segmenter } from './segmenter.ts';
import { FRAME } from './vad.ts';
import { SAMPLE_RATE } from './wav.ts';
import { editDistance, words } from './wer.ts';
import type { Detector, Frame } from '../types/audio.ts';
import type { CalibrationLevels, CalibrationResult, CalibrationSettings, CalibrationStage, CalibrationSummary, Finding, GridPoint, LanguageReport, Mark, ScriptItem } from '../types/calibration.ts';
import type { Model } from '../types/model.ts';

const FRAME_SEC = FRAME / SAMPLE_RATE; // 0.032 s
const FLOOR_DB = -100; // digital silence
/** A line touches a mark when they overlap this long: more than the segmenter's pre-roll (0.3 s) or tail (0.2 s) alone. */
const TOUCH_SEC = 0.25;
/** A gap between two speech runs inside a sentence counts as a pause from this length on (shorter ones are flicker). */
const MIN_PAUSE_FRAMES = 3;
/** Shorter runs of speech (under 128 ms) inside a sentence's span are a breath or a click, not words. */
const MIN_RUN_FRAMES = 4;
/** A setting differs from the room's only if it saves this much word error rate (0.5 points), or a sentence. */
const MIN_WER_GAIN = 0.005;

const range = (from: number, to: number, step: number) =>
  Array.from({ length: Math.round((to - from) / step) + 1 }, (_, i) => Number((from + i * step).toFixed(3)));

/** The settings tried: 9 thresholds × 11 pauses × 3 shortest speeches = 297 replays, and 9 detector runs. */
export const GRID = {
  thresholds: range(0.3, 0.7, 0.05),
  pausesMs: range(500, 1500, 100),
  minSpeechMs: [150, 250, 350],
};
export type Grid = typeof GRID;

/** Transcribes one line of the recording, told a language. start and end are seconds of the recording (a stand-in model uses them). */
export type Transcribe = (clip: { samples: Float32Array; start: number; end: number }, language: 'ro' | 'en') => Promise<string>;

export interface CalibrateOptions {
  /** The room's settings: the Settings panel's values (config.vad), which a profile must beat. */
  defaults: CalibrationSettings;
  /** A detector with this threshold; given back with release() when its run is done. Silero in the app. */
  detector(threshold: number): Detector;
  /** With none, nothing is transcribed and the pick goes by the counts alone. */
  transcribe?: Transcribe | null;
  /** The model's id, for the report. */
  model?: string | null;
  /**
   * Whether the model is told the language it hears (default true; see toldLanguage()). When it is not, the mixed and
   * English sentences are not transcribed told each language: the model would write the same twice.
   */
  languageHint?: boolean;
  /**
   * Whether the picked setting's mixed and English sentences are written out too, for the report (default true). The
   * app passes false: it has no language part, and shows only what the read sentences give.
   */
  allSentences?: boolean;
  preRollMs?: number;
  maxSegmentSec?: number;
  grid?: Partial<Grid>;
  /** At most this many settings besides the room's are transcribed (default: the best at each threshold). */
  shortlist?: number;
  now?: Date;
  log?(line: string): void;
  /**
   * How far it is: after each detector run, every 33 replays and each line transcribed. Between them the analysis
   * lets other work run (a server answers its other requests, and sends the progress).
   */
  onProgress?(stage: CalibrationStage, done: number, total: number): void;
  /** Stops it where it next reports progress: calibrate() then rejects with the signal's reason, detectors given back. */
  signal?: AbortSignal;
}

const db = (rms: number) => (rms > 0 ? Math.max(FLOOR_DB, 20 * Math.log10(rms)) : FLOOR_DB);
const scripted = (m: Mark) => m.kind === 'read' || m.kind === 'mixed' || m.kind === 'english';
/** A line of the recording told a language, as hypotheses() keeps what the model wrote for it (each line once). */
const lineKey = (language: 'ro' | 'en', line: { start: number; end: number }) => `${language}:${Math.round(line.start / FRAME_SEC)}:${Math.round(line.end / FRAME_SEC)}`;

/** Percentile of a list (0–100), by nearest rank; NaN when empty. */
export function percentile(values: ArrayLike<number>, p: number) {
  const v = Array.from(values).sort((a, b) => a - b);
  if (!v.length) return NaN;
  return v[Math.min(v.length - 1, Math.max(0, Math.ceil((p / 100) * v.length) - 1))];
}

/** The RMS level of every 32 ms frame, linear (as the Segmenter hands it to a detector) and in dBFS. */
export function frameLevels(samples: Float32Array) {
  const n = Math.floor(samples.length / FRAME);
  const rms = new Float64Array(n);
  const dbs = new Float64Array(n);
  for (let f = 0; f < n; f++) {
    let sum = 0;
    for (let i = f * FRAME; i < (f + 1) * FRAME; i++) sum += samples[i] * samples[i];
    rms[f] = Math.sqrt(sum / FRAME);
    dbs[f] = db(rms[f]);
  }
  return { rms, db: dbs };
}

/** One detector run over the whole recording: 1 where it heard speech, per frame. */
export function speechFlags(samples: Float32Array, detector: Detector, rms = frameLevels(samples).rms) {
  const flags = new Uint8Array(rms.length);
  for (let f = 0; f < rms.length; f++) flags[f] = detector.isSpeech(samples.subarray(f * FRAME, (f + 1) * FRAME), rms[f]) ? 1 : 0;
  return flags;
}

/** Frames of a detector run between two breaths (8 s of audio: a few milliseconds of Silero on a Mac). */
const FRAMES_PER_BREATH = 256;

/**
 * speechFlags(), awaiting `breathe()` every FRAMES_PER_BREATH frames. A run over a whole calibration takes Silero 0.2 to
 * 1 s; held in one piece it kept the server from answering a page for that long, and an HTTP request needs a few turns
 * of the event loop, so pages waited 3 to 4 s while an analysis ran (STRESS-CAL-02, in the cloud container).
 */
async function speechFlagsBreathing(samples: Float32Array, detector: Detector, rms: Float64Array, breathe: () => Promise<void>) {
  const flags = new Uint8Array(rms.length);
  for (let f = 0; f < rms.length; f++) {
    flags[f] = detector.isSpeech(samples.subarray(f * FRAME, (f + 1) * FRAME), rms[f]) ? 1 : 0;
    if (f % FRAMES_PER_BREATH === FRAMES_PER_BREATH - 1) await breathe();
  }
  return flags;
}

/**
 * The lines the app's Segmenter cuts from a detector run's flags with these settings, in seconds. The frames carry no
 * samples (the replay needs only the flags), so 297 replays take well under a second.
 */
export function replay(flags: Uint8Array, settings: CalibrationSettings, { preRollMs = 300, maxSegmentSec = 20 } = {}) {
  const lines: { start: number; end: number }[] = [];
  const empty = new Float32Array(0);
  const flagged: Detector = { name: 'silero', onsetFrames: 1, isSpeech: () => false }; // feed() reads frame.loud only
  const segmenter = new Segmenter({
    detector: flagged,
    silenceMs: settings.silenceMs,
    minSpeechMs: settings.minSpeechMs,
    preRollMs,
    maxSegmentSec,
    onSegment: ({ start, end }) => lines.push({ start, end }),
  });
  for (let f = 0; f < flags.length; f++) {
    const frame: Frame = { samples: empty, level: 0, loud: flags[f] === 1, index: f };
    segmenter.feed(frame);
  }
  segmenter.flush();
  return lines;
}

const overlap = (a: { start: number; end: number }, b: { start: number; end: number }) => Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));

/** For every line: the mark it overlaps most (its mark), and every scripted or free mark it touches. */
function assign(lines: { start: number; end: number }[], marks: Mark[]) {
  return lines.map((line) => {
    let best: Mark | null = null;
    let most = 0;
    const touched: Mark[] = [];
    for (const m of marks) {
      if (m.kind === 'silence') continue;
      const o = overlap(line, m);
      if (o >= TOUCH_SEC || (o > 0 && o >= 0.9 * (line.end - line.start))) touched.push(m);
      if (o > most) [best, most] = [m, o];
    }
    return { line, mark: touched.length ? best : null, touched };
  });
}

/** The read sentences each mark got: how many lines went to it (0 = missed, 2+ = cut). */
export function linesPerMark(lines: { start: number; end: number }[], marks: Mark[]) {
  const count = new Map(marks.filter(scripted).map((m) => [m.id, 0]));
  for (const { mark } of assign(lines, marks)) if (mark && count.has(mark.id)) count.set(mark.id, (count.get(mark.id) as number) + 1);
  return count;
}

/** What one setting's lines did, counted against the marks (no WER yet). */
export function score(lines: { start: number; end: number }[], marks: Mark[], settings: CalibrationSettings): GridPoint {
  const assigned = assign(lines, marks);
  const touchedIds = new Set(assigned.flatMap((a) => a.touched.map((m) => m.id)));
  const own = new Map<string, number>();
  for (const { mark } of assigned) if (mark) own.set(mark.id, (own.get(mark.id) ?? 0) + 1);
  const read = marks.filter(scripted);
  const missed = read.filter((m) => !touchedIds.has(m.id));
  const free = assigned.filter((a) => a.mark?.kind === 'free');
  return {
    ...settings,
    cut: read.filter((m) => (own.get(m.id) ?? 0) >= 2).length,
    merged: assigned.filter((a) => a.touched.filter(scripted).length >= 2).length,
    missed: missed.length,
    missedShort: missed.filter((m) => m.short).length,
    falseSegments: assigned.filter((a) => !a.mark).length,
    freeLines: free.length,
    freeUnder1s: free.filter((a) => a.line.end - a.line.start < 1).length,
    wer: null,
    lines,
  };
}

const sameSettings = (a: CalibrationSettings, b: CalibrationSettings) =>
  a.vadThreshold === b.vadThreshold && a.silenceMs === b.silenceMs && a.minSpeechMs === b.minSpeechMs;
const errors = (p: GridPoint) => p.missed + p.cut + p.merged;

/**
 * Better first: fewest missed, then cut and merged, then false lines; then the higher threshold (less of another
 * person's speech gets through), a pause at least `safePauseMs` (this person's pauses inside a sentence plus 100 ms,
 * at that threshold), the shorter pause (lines sooner), the shortest speech nearest the room's.
 */
export function rank(defaults: CalibrationSettings, safePauseMs: (threshold: number) => number = () => 0) {
  const unsafe = (p: GridPoint) => (p.silenceMs < safePauseMs(p.vadThreshold) ? 1 : 0);
  return (a: GridPoint, b: GridPoint) =>
    a.missed - b.missed || (a.cut + a.merged) - (b.cut + b.merged) || a.falseSegments - b.falseSegments
    || b.vadThreshold - a.vadThreshold || unsafe(a) - unsafe(b) || a.silenceMs - b.silenceMs
    || Math.abs(a.minSpeechMs - defaults.minSpeechMs) - Math.abs(b.minSpeechMs - defaults.minSpeechMs);
}

/** The best eligible setting at each threshold, by rank: the settings worth transcribing. */
export function shortlistOf(points: GridPoint[], defaults: GridPoint, fewestShortMissed: number, byRank: (a: GridPoint, b: GridPoint) => number) {
  const best = new Map<number, GridPoint>();
  for (const p of points.filter((q) => !sameSettings(q, defaults) && eligible(q, defaults, fewestShortMissed)).sort(byRank)) {
    if (!best.has(p.vadThreshold)) best.set(p.vadThreshold, p);
  }
  return [...best.values()].sort(byRank);
}

/** Within the room's limits: no more sentences cut, merged or lines invented than with the room's settings. */
const withinRoom = (p: GridPoint, defaults: GridPoint) => p.cut <= defaults.cut && p.merged <= defaults.merged && p.falseSegments <= defaults.falseSegments;

/**
 * The fewest short replies missed by a setting within the room's limits (never more than the room's own count): a
 * setting that hears a reply only by also inventing a line or cutting a sentence does not raise the bar for the others.
 */
export function fewestShortMissedOf(points: GridPoint[], defaults: GridPoint) {
  return Math.min(defaults.missedShort, ...points.filter((p) => withinRoom(p, defaults)).map((p) => p.missedShort));
}

/**
 * Settings that may replace the room's: within the room's limits, and missing no more short replies than the best
 * setting within them (fewestShortMissedOf: none, when one hears them all without a false line).
 */
export function eligible(p: GridPoint, defaults: GridPoint, fewestShortMissed: number) {
  return p.missedShort <= fewestShortMissed && withinRoom(p, defaults);
}

/** What a setting saves against the room's: sentences (missed, cut or merged), and WER points when both were transcribed. */
function savings(p: GridPoint, defaults: GridPoint) {
  return { sentences: errors(defaults) - errors(p), wer: p.wer !== null && defaults.wer !== null ? defaults.wer - p.wer : 0 };
}

/**
 * Worth changing to: it saves at least one sentence or 0.5 WER points against the room's, and its WER is not 0.5
 * points or more above the room's (a sentence saved that the model then writes worse is no gain). WER differences under
 * 0.5 points are noise (a word or two of the script).
 */
function worthIt(p: GridPoint, defaults: GridPoint) {
  const saved = savings(p, defaults);
  return !sameSettings(p, defaults) && (saved.sentences >= 1 || saved.wer >= MIN_WER_GAIN - 1e-9) && saved.wer > -MIN_WER_GAIN + 1e-9;
}

/**
 * The choice among the eligible settings worth changing to (worthIt): the lowest WER, where WERs within 0.5 points of
 * it tie and go by rank() (fewer sentences missed, cut or merged first); by rank alone when nothing was transcribed. The
 * room's settings when none is worth it; `best` is then the closest setting (the lowest WER, then rank), for the report.
 */
export function choose(defaults: GridPoint, candidates: GridPoint[], fewestShortMissed: number, byRank = rank(defaults)) {
  const pool = candidates.filter((p) => !sameSettings(p, defaults) && eligible(p, defaults, fewestShortMissed));
  const transcribed = defaults.wer !== null && pool.every((p) => p.wer !== null);
  const werOf = (p: GridPoint) => (transcribed ? p.wer as number : 0);
  const worth = pool.filter((p) => worthIt(p, defaults));
  const lowest = Math.min(...worth.map(werOf));
  const best = worth.filter((p) => werOf(p) < lowest + MIN_WER_GAIN - 1e-9).sort(byRank)[0];
  if (best) {
    const saved = savings(best, defaults);
    return { pick: best, differs: true, savedSentences: saved.sentences, savedWer: saved.wer, best };
  }
  const closest = [...pool].sort((a, b) => werOf(a) - werOf(b) || byRank(a, b))[0] ?? defaults;
  return { pick: defaults, differs: false, savedSentences: 0, savedWer: 0, best: closest };
}

export interface Decision {
  fewestShortMissed: number;
  /** The settings transcribed besides the room's: the best eligible at each threshold, and the pick if it was not one. */
  shortlist: GridPoint[];
  pick: GridPoint;
  differs: boolean;
  /** choose()'s best (the closest setting when the room's are kept), before changes were put back to the room's. */
  best: GridPoint;
}

/**
 * Steps 3 and 4 of a calibration, on the scored grid: the shortlist, its WER (scoreWer sets p.wer when there is a
 * model), the choice, and then as few changes from the room's as do as well. A variant with some values put back to
 * the room's (variant() scores it) replaces the best when it is still worth changing to against the room's, makes no
 * more errors, false lines or missed short replies than the best, and its WER is within 0.5 points of the best's.
 */
export async function decide(defaults: GridPoint, points: GridPoint[], { byRank, scoreWer, variant, most = Infinity }: {
  byRank: (a: GridPoint, b: GridPoint) => number;
  scoreWer(p: GridPoint): Promise<void>;
  variant(s: CalibrationSettings): GridPoint;
  most?: number;
}): Promise<Decision> {
  const fewestShortMissed = fewestShortMissedOf(points, defaults);
  const shortlist = shortlistOf(points, defaults, fewestShortMissed, byRank).slice(0, most);
  for (const p of [defaults, ...shortlist]) await scoreWer(p);
  const { pick: chosen, differs, best } = choose(defaults, shortlist, fewestShortMissed, byRank);
  let pick = chosen;
  if (differs) {
    for (const s of fewerChanges(best, defaults)) {
      const v = variant(s);
      if (!eligible(v, defaults, fewestShortMissed) || errors(v) > errors(best) || v.falseSegments > best.falseSegments || v.missedShort > best.missedShort) continue;
      await scoreWer(v);
      if (!worthIt(v, defaults) || (v.wer !== null && best.wer !== null && v.wer >= best.wer + MIN_WER_GAIN - 1e-9)) continue;
      pick = v;
      if (!shortlist.includes(v)) shortlist.push(v);
      break;
    }
  }
  return { fewestShortMissed, shortlist, pick, differs, best };
}

/**
 * The same settings with some of them put back to the room's, fewest changes first: a profile changes only what this
 * person needs (a pause of 1.1 s, say, and the room's threshold).
 */
export function fewerChanges(best: CalibrationSettings, room: CalibrationSettings): CalibrationSettings[] {
  const keys = (['vadThreshold', 'silenceMs', 'minSpeechMs'] as const).filter((k) => best[k] !== room[k]);
  const out: { s: CalibrationSettings; changed: number }[] = [];
  for (let mask = 1; mask < 1 << keys.length; mask++) { // a non-empty set of keys put back
    const s = { vadThreshold: best.vadThreshold, silenceMs: best.silenceMs, minSpeechMs: best.minSpeechMs };
    keys.forEach((k, i) => { if (mask & (1 << i)) s[k] = room[k]; });
    const changed = keys.length - keys.filter((_, i) => mask & (1 << i)).length;
    if (changed > 0) out.push({ s, changed });
  }
  return out.sort((a, b) => a.changed - b.changed).map((o) => o.s);
}

/** Pauses inside the read sentences (between the first and the last speech frame of each), in ms. */
export function pausesInside(flags: Uint8Array, marks: Mark[]) {
  const pauses: number[] = [];
  let speechFrames = 0;
  let wordCount = 0;
  for (const m of marks.filter(scripted)) {
    const from = Math.max(0, Math.floor(m.start / FRAME_SEC));
    const to = Math.min(flags.length - 1, Math.ceil(m.end / FRAME_SEC));
    // Runs of speech too short to make a line (a breath, a click) count as quiet: they neither start nor end a sentence.
    const own = flags.slice(from, to + 1);
    for (let f = 0, run = 0; f <= own.length; f++) {
      if (f < own.length && own[f]) run++;
      else {
        if (run && run < MIN_RUN_FRAMES) own.fill(0, f - run, f);
        run = 0;
      }
    }
    let first = -1;
    let last = -1;
    for (let f = 0; f < own.length; f++) if (own[f]) [first, last] = [first < 0 ? f : first, f];
    if (first < 0) continue;
    speechFrames += last - first + 1;
    wordCount += words(m.text ?? '').length;
    let run = 0;
    for (let f = first; f <= last; f++) {
      if (own[f]) {
        if (run >= MIN_PAUSE_FRAMES) pauses.push(Math.round(run * FRAME_SEC * 1000));
        run = 0;
      } else run++;
    }
  }
  return {
    pauses,
    p95: pauses.length ? percentile(pauses, 95) : 0,
    max: pauses.length ? Math.max(...pauses) : 0,
    wordsPerSecond: speechFrames ? wordCount / (speechFrames * FRAME_SEC) : 0,
  };
}

/** The mic's noise (the silence part) and the person's level (speech frames of the read part). */
export function measureLevels(dbs: Float64Array, flags: Uint8Array, marks: Mark[]): CalibrationLevels {
  const inside = (m: Mark, f: number) => f * FRAME_SEC >= m.start && (f + 1) * FRAME_SEC <= m.end;
  const quiet = marks.filter((m) => m.kind === 'silence');
  const read = marks.filter(scripted);
  const noise: number[] = [];
  const speech: number[] = [];
  for (let f = 0; f < dbs.length; f++) {
    if (quiet.some((m) => inside(m, f))) noise.push(dbs[f]);
    else if (flags[f] && read.some((m) => inside(m, f))) speech.push(dbs[f]);
  }
  if (!noise.length) for (let f = 0; f < dbs.length; f++) if (!flags[f] && !read.some((m) => inside(m, f))) noise.push(dbs[f]);
  const noiseDb = percentile(noise, 20);
  const speechDb = percentile(speech, 50);
  return { noiseDb, speechDb, speechAboveNoiseDb: speechDb - noiseDb };
}

/**
 * Each scripted mark's reference and what the lines assigned to it say. The lines are assigned against all the marks;
 * only those that went to a mark `only` keeps are sent to the model (the read sentences alone, for the WER).
 */
async function hypotheses(samples: Float32Array, lines: { start: number; end: number }[], marks: Mark[], transcribe: Transcribe,
  language: 'ro' | 'en', cache: Map<string, string>, only: (m: Mark) => boolean = scripted) {
  const out = new Map<string, string[]>(marks.filter((m) => scripted(m) && only(m)).map((m) => [m.id, []]));
  for (const { line, mark } of assign(lines, marks)) {
    if (!mark || !out.has(mark.id)) continue;
    const key = lineKey(language, line);
    if (!cache.has(key)) {
      const clip = samples.subarray(Math.round(line.start * SAMPLE_RATE), Math.round(line.end * SAMPLE_RATE));
      cache.set(key, (await transcribe({ samples: clip, start: line.start, end: line.end }, language)).trim());
    }
    (out.get(mark.id) as string[]).push(cache.get(key) as string);
  }
  return new Map([...out].map(([id, texts]) => [id, texts.filter(Boolean).join(' ')]));
}

/** Corpus word error rate over these marks: all edits over all reference words. */
export function corpusWer(marks: Mark[], said: Map<string, string>) {
  let edits = 0;
  let total = 0;
  for (const m of marks) {
    const ref = words(m.text ?? '');
    edits += editDistance(ref, words(said.get(m.id) ?? ''));
    total += ref.length;
  }
  return total ? edits / total : 0;
}

/** What the lines of one setting say, per mark (for the report and the model check). */
export async function transcribeLines(samples: Float32Array, lines: { start: number; end: number }[], marks: Mark[], transcribe: Transcribe, language: 'ro' | 'en' = 'ro') {
  return hypotheses(samples, lines, marks, transcribe, language, new Map());
}

/**
 * The language part: the read, mixed and English sentences told Romanian, then told English, at the picked setting.
 * Romanian is kept unless English is better over all of them; English sentences that come out much better told
 * English point to Auto (#73), which is not in the app yet.
 */
async function languageReport(samples: Float32Array, lines: { start: number; end: number }[], marks: Mark[], transcribe: Transcribe, cache: Map<string, string>): Promise<LanguageReport | null> {
  const parts = (['read', 'mixed', 'english'] as const).filter((k) => marks.some((m) => m.kind === k));
  if (!parts.includes('mixed') && !parts.includes('english')) return null;
  const all = marks.filter(scripted);
  const said = { ro: await hypotheses(samples, lines, marks, transcribe, 'ro', cache), en: await hypotheses(samples, lines, marks, transcribe, 'en', cache) };
  const byPart: LanguageReport['byPart'] = {};
  for (const k of parts) {
    const ms = all.filter((m) => m.kind === k);
    byPart[k] = { ro: corpusWer(ms, said.ro), en: corpusWer(ms, said.en) };
  }
  const wer = { ro: corpusWer(all, said.ro), en: corpusWer(all, said.en) };
  const best = new Map(all.map((m) => {
    const one = [m];
    return [m.id, corpusWer(one, said.ro) <= corpusWer(one, said.en) ? said.ro.get(m.id) ?? '' : said.en.get(m.id) ?? ''];
  }));
  const bestPerSentence = corpusWer(all, best);
  const english = byPart.english;
  let pick: LanguageReport['pick'] = wer.en < wer.ro ? 'en' : 'ro';
  let code: LanguageReport['code'] = pick === 'ro' ? 'ro-as-good' : 'en-better';
  let reason = pick === 'ro' ? 'Romanian is as good or better over all the sentences.' : 'English is better over all the sentences.';
  if (pick === 'ro' && english && english.ro !== undefined && english.en !== undefined && english.ro - english.en >= 0.1 && wer.ro - bestPerSentence >= MIN_WER_GAIN) {
    pick = 'auto';
    code = 'auto-helps';
    reason = `The English sentences come out ${(100 * (english.ro - english.en)).toFixed(1)} points better told English, and Auto could bring the whole script from ${(100 * wer.ro).toFixed(1)} to ${(100 * bestPerSentence).toFixed(1)} % at best: a case for Auto (#73). Until then, Romanian.`;
  }
  return { wer, byPart, bestPerSentence, pick, code, reason };
}

/**
 * Whether a model is told the language it hears, so that the language part means something: whisper.cpp, Apple's
 * dictation and ElevenLabs are; a python-nemo model hears the one language it was built with (nemo.lang), sherpa-onnx
 * takes no language, and transcribe.cpp passes a hint only to a model that lists the language (`languages`, known once
 * it is loaded: Canary lists them, Parakeet none).
 */
export function toldLanguage(model: Pick<Model, 'engine'>, languages: readonly string[] = []) {
  if (model.engine === 'python-nemo' || model.engine === 'sherpa-onnx') return false;
  if (model.engine === 'transcribe.cpp') return languages.includes('en') && languages.includes('ro');
  return true;
}

/** The whole calibration of one recording. */
export async function calibrate(samples: Float32Array, marks: Mark[], options: CalibrateOptions): Promise<CalibrationResult> {
  const { defaults: room, model = null, languageHint = true, allSentences = true, preRollMs = 300, maxSegmentSec = 20, log = () => {}, onProgress = () => {}, signal } = options;
  const grid = { ...GRID, ...options.grid };
  const timing = { preRollMs, maxSegmentSec };
  if (!marks.some(scripted)) throw new Error('The marks have no read sentence: nothing to calibrate on.');
  signal?.throwIfAborted();
  // Between steps, and every few seconds of audio in a detector run: stop when asked, and let the event loop run (the
  // detector and the replays are synchronous work).
  const breathe = async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    signal?.throwIfAborted();
  };
  // Each line sent to the model is counted for the progress; `transcribing` is the stage it is counted under. Its total
  // is said before the lines go: the bar never stands full while lines are still being written out.
  let transcribing: { stage: CalibrationStage; done: number; total: number } = { stage: 'transcribe', done: 0, total: 0 };
  const transcribe: Transcribe | null = options.transcribe ? async (clip, language) => {
    const text = await (options.transcribe as Transcribe)(clip, language);
    transcribing.done++;
    transcribing.total = Math.max(transcribing.total, transcribing.done); // only if a count below missed a line
    onProgress(transcribing.stage, transcribing.done, transcribing.total);
    await breathe();
    return text;
  } : null;

  // 1. One detector run per threshold (the room's included).
  const { rms, db: dbs } = frameLevels(samples);
  const thresholds = [...new Set([...grid.thresholds, room.vadThreshold])].sort((a, b) => a - b);
  const flags = new Map<number, Uint8Array>();
  onProgress('detect', 0, thresholds.length);
  await breathe(); // the lines so far go out before the first detector run
  for (const threshold of thresholds) {
    const detector = options.detector(threshold);
    try {
      flags.set(threshold, await speechFlagsBreathing(samples, detector, rms, breathe));
    } finally {
      detector.release?.();
    }
    onProgress('detect', flags.size, thresholds.length);
    await breathe();
  }
  log(`Voice detector run at ${thresholds.length} thresholds.`);

  // 2. Every setting of the grid, replayed and counted.
  const points: GridPoint[] = [];
  const replays = grid.thresholds.length * grid.pausesMs.length * grid.minSpeechMs.length;
  onProgress('replay', 0, replays);
  for (const vadThreshold of grid.thresholds) {
    for (const silenceMs of grid.pausesMs) {
      for (const minSpeechMs of grid.minSpeechMs) {
        const s = { vadThreshold, silenceMs, minSpeechMs };
        points.push(score(replay(flags.get(vadThreshold) as Uint8Array, s, timing), marks, s));
        if (points.length % 33 === 0 || points.length === replays) {
          onProgress('replay', points.length, replays);
          await breathe();
        }
      }
    }
  }
  const defaults = points.find((p) => sameSettings(p, room)) ?? score(replay(flags.get(room.vadThreshold) as Uint8Array, room, timing), marks, room);
  log(`${points.length} settings replayed.`);

  // 3 and 4. The shortlist (the best eligible setting at each threshold), transcribed and scored; the choice, then as
  // few changes from the room's as do as well.
  const safe = new Map(thresholds.map((t) => [t, pausesInside(flags.get(t) as Uint8Array, marks).p95 + 100]));
  const byRank = rank(room, (t) => safe.get(t) ?? 0);
  const cache = new Map<string, string>();
  const isRead = (m: Mark) => m.kind === 'read';
  const romanian = marks.filter(isRead);
  const key = (s: CalibrationSettings) => `${s.vadThreshold}/${s.silenceMs}/${s.minSpeechMs}`;
  const byKey = new Map(points.map((p) => [key(p), p]));
  /** The lines of `lines` that hypotheses() sends to the model for the marks `only` keeps (told Romanian). */
  const sent = (lines: { start: number; end: number }[], only: (m: Mark) => boolean) =>
    assign(lines, marks).filter((x) => x.mark && scripted(x.mark) && only(x.mark)).map(({ line }) => lineKey('ro', line));
  /** Lines the model has not written out yet: the total grows by them first (a setting tried beyond the plan). */
  const announce = (lines: { start: number; end: number }[], only: (m: Mark) => boolean) => {
    const fresh = new Set(sent(lines, only).filter((k) => !cache.has(k))).size;
    if (transcribing.done + fresh <= transcribing.total) return;
    transcribing.total = transcribing.done + fresh;
    onProgress(transcribing.stage, transcribing.done, transcribing.total);
  };
  if (transcribe) {
    // The lines the room's settings and the shortlist will send to the model (each once): the progress bar's length.
    const planned = [defaults, ...shortlistOf(points, defaults, fewestShortMissedOf(points, defaults), byRank).slice(0, options.shortlist ?? Infinity)];
    transcribing.total = new Set(planned.flatMap((p) => sent(p.lines, isRead))).size;
    onProgress('transcribe', 0, transcribing.total);
  }
  const { fewestShortMissed, shortlist, pick, differs, best } = await decide(defaults, points, {
    byRank,
    // The read sentences alone: the WER is theirs (the mixed and English ones are the language part's).
    scoreWer: async (p) => {
      if (!transcribe || p.wer !== null) return;
      announce(p.lines, isRead);
      p.wer = corpusWer(romanian, await hypotheses(samples, p.lines, marks, transcribe, 'ro', cache, isRead));
    },
    variant: (s) => byKey.get(key(s)) ?? score(replay(flags.get(s.vadThreshold) as Uint8Array, s, timing), marks, s),
    most: options.shortlist ?? Infinity,
  });
  if (transcribe) log(`${1 + shortlist.length} settings transcribed (${cache.size} lines).`);
  const savedWer = pick.wer !== null && defaults.wer !== null ? defaults.wer - pick.wer : 0;
  const pauses = pausesInside(flags.get(pick.vadThreshold) as Uint8Array, marks);
  const levels = measureLevels(dbs, flags.get(room.vadThreshold) as Uint8Array, marks);
  const notes: string[] = [];
  const findings: Finding[] = [];
  const points1 = (x: number) => Math.round(1000 * x) / 10; // WER as points, to one decimal: 0.0534 → 5.3
  const fmt = (s: CalibrationSettings) => `threshold ${s.vadThreshold.toFixed(2)}, pause ${(s.silenceMs / 1000).toFixed(1)} s, shortest speech ${(s.minSpeechMs / 1000).toFixed(2)} s`;
  if (differs) {
    const saved = [
      defaults.missed - pick.missed > 0 && `${defaults.missed - pick.missed} sentence(s) missed`,
      defaults.cut - pick.cut > 0 && `${defaults.cut - pick.cut} cut in two`,
      defaults.merged - pick.merged > 0 && `${defaults.merged - pick.merged} merged`,
      savedWer >= MIN_WER_GAIN - 1e-9 && `${(100 * savedWer).toFixed(1)} WER points`,
    ].filter(Boolean);
    notes.push(`Recommended: ${fmt(pick)}. Against the room's settings (${fmt(room)}) it saves ${saved.join(', ') || 'missed short replies'}.`);
    findings.push({ code: 'own', missed: Math.max(0, defaults.missed - pick.missed), cut: Math.max(0, defaults.cut - pick.cut), merged: Math.max(0, defaults.merged - pick.merged), werPoints: Math.max(0, points1(savedWer)) });
  } else {
    findings.push({ code: 'room-suits' });
    notes.push(`The room's settings suit this person (${fmt(room)}): no setting within their limits saves a sentence${transcribe ? ' or 0.5 WER points' : ''}.`);
    const near = savings(best, defaults);
    if (!sameSettings(best, defaults) && near.sentences > 0 && near.wer <= -MIN_WER_GAIN + 1e-9) {
      notes.push(`The closest was ${fmt(best)}: it saves ${near.sentences} sentence(s), but the model's WER is ${(-100 * near.wer).toFixed(1)} points higher there.`);
      findings.push({ code: 'closest', settings: settingsOf(best), sentences: near.sentences, werPoints: points1(near.wer) });
    } else if (!sameSettings(best, defaults) && (near.sentences > 0 || near.wer > 0)) {
      notes.push(`The closest was ${fmt(best)}: ${near.sentences} sentence(s)${transcribe ? `, ${(100 * near.wer).toFixed(1)} WER points` : ''}, too little to change.`);
      findings.push({ code: 'closest', settings: settingsOf(best), sentences: near.sentences, werPoints: points1(near.wer) });
    }
  }
  const fewestAnywhere = Math.min(defaults.missedShort, ...points.map((p) => p.missedShort));
  if (fewestAnywhere > 0) {
    notes.push(`No setting hears ${fewestAnywhere === 1 ? 'one short reply' : `${fewestAnywhere} short replies`}: check the recording there.`);
    findings.push({ code: 'short-unheard', n: fewestAnywhere });
  }
  if (fewestShortMissed > fewestAnywhere) {
    const hears = points.filter((p) => p.missedShort < fewestShortMissed).sort((a, b) => b.vadThreshold - a.vadThreshold)[0] as GridPoint;
    const more = fewestShortMissed - hears.missedShort;
    notes.push(`At threshold ${hears.vadThreshold.toFixed(2)} the detector hears ${more === 1 ? 'one more short reply' : `${more} more short replies`}, but it also cuts, merges or invents lines there (${hears.cut} cut, ${hears.merged} merged, ${hears.falseSegments} false, against the room's ${defaults.cut}, ${defaults.merged} and ${defaults.falseSegments}): not recommended.`);
    findings.push({ code: 'more-short-at-cost', threshold: hears.vadThreshold, more });
  }
  if (pauses.p95 && pick.silenceMs < pauses.p95 + 100) {
    notes.push(`The pause setting (${pick.silenceMs} ms) is under this person's pauses inside a sentence (95 % under ${pauses.p95} ms) plus 100 ms: some sentences may be cut in a real meeting.`);
    findings.push({ code: 'pause-under-own', silenceMs: pick.silenceMs, p95: pauses.p95 });
  }
  if (levels.speechAboveNoiseDb < 15) {
    notes.push(`Speech is only ${levels.speechAboveNoiseDb.toFixed(0)} dB above this mic's noise: the mic may be too far from the person.`);
    findings.push({ code: 'quiet-voice', db: Math.round(levels.speechAboveNoiseDb) });
  }
  if (!transcribe) {
    notes.push('Nothing was transcribed (no model), so the pick goes by the counts alone.');
    findings.push({ code: 'no-model' });
  }

  const sayFor = allSentences ? scripted : isRead;
  if (transcribe) announce(pick.lines, sayFor);
  const said = transcribe ? Object.fromEntries(await hypotheses(samples, pick.lines, marks, transcribe, 'ro', cache, sayFor)) : null;
  let far: string[] = [];
  if (said) { // a last check of the marks: a sentence skipped or read out of order shifts the text of those after it
    const heard = linesPerMark(pick.lines, marks);
    const saidMap = new Map(Object.entries(said));
    const farMarks = romanian.filter((m) => (heard.get(m.id) ?? 0) > 0 && corpusWer([m], saidMap) >= 0.6);
    far = farMarks.map((m) => m.id);
    if (far.length) {
      notes.push(`${far.join(', ')}: the model's text is far from the script there (60 % of the words or more wrong). Check their marks: a sentence skipped or read out of order shifts the ones after it.`);
      findings.push({ code: 'far', ids: far });
    }
  }
  if (transcribe && languageHint && marks.some((m) => m.kind === 'mixed' || m.kind === 'english')) {
    // Told Romanian, then told English: the mixed and English sentences twice, the read ones once more (told English).
    transcribing = { stage: 'language', done: 0, total: marks.filter(scripted).length + marks.filter((m) => m.kind === 'mixed' || m.kind === 'english').length };
    onProgress('language', 0, transcribing.total);
  }
  const language = transcribe && languageHint ? await languageReport(samples, pick.lines, marks, transcribe, cache) : null;
  if (language) notes.push(`Language: ${language.pick === 'auto' ? 'Auto' : language.pick === 'ro' ? 'Romanian' : 'English'}. ${language.reason}`);
  if (transcribe && !languageHint && marks.some((m) => m.kind === 'mixed' || m.kind === 'english')) {
    notes.push(`Language: not compared. ${model ?? 'The model'} is not told a language (it writes the same told Romanian or English), so the mixed and English sentences say nothing about Auto (#73) with it.`);
  }

  return {
    at: (options.now ?? new Date()).toISOString(),
    model: transcribe ? model : null,
    seconds: samples.length / SAMPLE_RATE,
    levels,
    wordsPerSecond: pauses.wordsPerSecond,
    pauseP95Ms: pauses.p95,
    pauseMaxMs: pauses.max,
    defaults,
    grid: points,
    shortlist,
    pick,
    differs,
    notes,
    said,
    language,
    findings,
    far,
  };
}

const round1 = (x: number) => Math.round(10 * x) / 10;
const settingsOf = ({ vadThreshold, silenceMs, minSpeechMs }: CalibrationSettings): CalibrationSettings => ({ vadThreshold, silenceMs, minSpeechMs });
const countsOf = ({ cut, merged, missed, missedShort, falseSegments }: GridPoint) => ({ cut, merged, missed, missedShort, falseSegments });

/**
 * What the page's result screens need (POST /calibrate's answer): the verdict, the two settings and what each did,
 * the levels and the findings. No grid, no lines and no text, so it stays small (under 4 KB); `marks` gives how many
 * read sentences and short replies there were. A cloud model's place is said by the caller (the 'cloud-model' finding).
 */
export function toSummary(r: CalibrationResult, marks: Mark[]): CalibrationSummary {
  const read = marks.filter((m) => m.kind === 'read');
  return {
    verdict: r.differs ? 'own' : 'room',
    room: settingsOf(r.defaults),
    pick: settingsOf(r.pick),
    counts: { room: countsOf(r.defaults), pick: countsOf(r.pick) },
    read: read.length,
    shortRead: read.filter((m) => m.short).length,
    wer: { room: r.defaults.wer, pick: r.pick.wer },
    levels: { noiseDb: round1(r.levels.noiseDb), speechDb: round1(r.levels.speechDb), speechAboveNoiseDb: round1(r.levels.speechAboveNoiseDb) },
    pauseP95Ms: r.pauseP95Ms,
    wordsPerSecond: Math.round(100 * r.wordsPerSecond) / 100,
    findings: r.findings.map((f) => ({ ...f })),
    far: [...r.far],
    language: r.language && { pick: r.language.pick, code: r.language.code, wer: { ...r.language.wer }, bestPerSentence: r.language.bestPerSentence },
    model: r.model,
    tried: r.grid.length,
    transcribed: r.model ? 1 + r.shortlist.length : 0,
    seconds: r.seconds,
    at: r.at,
  };
}

// ---------- finding the script in a recording made without the page (npm run calibrate without --marks) ----------

export interface AutoMarks {
  marks: Mark[];
  /** Two items are told apart by a quiet gap at least this long (s). */
  gapSec: number;
  noiseDb: number;
  /** Items to check over the waveform before calibrating: probably skipped, split, read twice, or of the wrong length. */
  suspicious: string[];
  /** What is wrong with them, a sentence each. */
  problems: string[];
}

/** An item left out, or a stretch of speech that is no item, costs as much as one item about 5.6 times too long or short. */
const ALIGN_PENALTY = 3;

/**
 * The items laid on the stretches of speech in order, at the least cost: an item on a stretch costs
 * log(length / expected)², an item left out (skipped) or a stretch that is no item (a cough, a sentence split by a long
 * pause or read twice) ALIGN_PENALTY each; the stretches after the last item are the free talk (at least one when there
 * is free talk). One stretch per item when that is as cheap as anything else. `at[i]` is item i's stretch (−1: left
 * out); `extra` the stretches that are no item; `end` the first stretch of the free talk.
 */
function align(lengths: number[], expected: number[], free: boolean) {
  const n = expected.length;
  const m = lengths.length;
  const cost = Array.from({ length: n + 1 }, () => new Float64Array(m + 1).fill(Infinity));
  const step = Array.from({ length: n + 1 }, () => new Uint8Array(m + 1)); // 1 on a stretch, 2 item left out, 3 extra stretch
  cost[0][0] = 0;
  const relax = (i: number, k: number, v: number, how: number) => {
    if (v < cost[i][k] - 1e-12) {
      cost[i][k] = v;
      step[i][k] = how;
    }
  };
  for (let i = 0; i <= n; i++) {
    for (let k = 0; k <= m; k++) {
      const c = cost[i][k];
      if (c === Infinity) continue;
      if (i < n && k < m) relax(i + 1, k + 1, c + Math.log(lengths[k] / expected[i]) ** 2, 1); // tried first: wins ties
      if (i < n) relax(i + 1, k, c + ALIGN_PENALTY, 2);
      if (k < m) relax(i, k + 1, c + ALIGN_PENALTY, 3);
    }
  }
  const last = m - (free ? 1 : 0);
  let end = Math.min(n, last);
  for (let k = 0; k <= last; k++) if (cost[n][k] < cost[n][end] - 1e-9) end = k;
  const at = new Array<number>(n).fill(-1);
  const extra: number[] = [];
  for (let i = n, k = end; i > 0 || k > 0;) {
    const how = step[i][k];
    if (how === 1) at[--i] = --k;
    else if (how === 2) i--;
    else extra.unshift(--k);
  }
  return { at, extra, end, cost: cost[n][end] };
}

/**
 * The script's items in a recording made by reading it aloud (printableScript): 10 s of quiet, the sentences with a
 * few seconds between them, then free talk. Speech is found by level alone (12 dB or so above the quiet part's noise),
 * independent of the voice detector being measured; the gap that tells two items apart is the one (1.0 to 3.0 s)
 * whose items' lengths best fit their words. The items are then laid on the stretches of speech allowing for one left
 * out or an extra stretch (align()): any such, and any item far from its expected length, is in `suspicious`, and the
 * marks are not to be used before they are checked. Throws when the recording does not hold the script.
 */
export function autoMarks(samples: Float32Array, script: ScriptItem[]): AutoMarks {
  const { db: dbs } = frameLevels(samples);
  const n = dbs.length;
  const items = script.filter((i) => i.kind !== 'silence' && i.kind !== 'free');
  const free = script.find((i) => i.kind === 'free');
  const quietFrames = Math.min(n, Math.round(8 / FRAME_SEC));
  let noiseDb = percentile(dbs.subarray(0, quietFrames), 20);
  const loudDb = percentile(dbs, 90);
  const activeDb = () => noiseDb + Math.max(6, Math.min(15, (loudDb - noiseDb) / 2));

  const islands = (above: number) => {
    const out: { start: number; end: number }[] = [];
    let from = -1;
    for (let f = 0; f <= n; f++) {
      const on = f < n && dbs[f] >= above;
      if (on && from < 0) from = f;
      if (!on && from >= 0) {
        if (f - from >= 3) out.push({ start: from * FRAME_SEC, end: f * FRAME_SEC });
        from = -1;
      }
    }
    return out;
  };
  let found = islands(activeDb());
  if (!found.length) throw new Error('No speech found in the recording.');
  if (found[0].start < 3) throw new Error(`Speech starts at ${found[0].start.toFixed(1)} s: the recording should start with 10 s of quiet.`);
  if (found[0].start < 8.3) { // the person started early: measure the noise over the quiet they left
    noiseDb = percentile(dbs.subarray(0, Math.floor((found[0].start - 0.3) / FRAME_SEC)), 20);
    found = islands(activeDb());
  }

  const group = (gap: number) => found.reduce<{ start: number; end: number }[]>((out, isl) => {
    const last = out.at(-1);
    if (last && isl.start - last.end < gap) last.end = isl.end;
    else out.push({ ...isl });
    return out;
  }, []);
  const expected = (i: ScriptItem) => Math.max(0.4, words(i.text).length / 2.6); // s; Romanian read aloud, about 2.6 words a second
  let best: { gap: number; groups: { start: number; end: number }[]; cost: number } | null = null;
  for (const gap of range(1.0, 3.0, 0.1)) {
    const groups = group(gap);
    if (groups.length < items.length + (free ? 1 : 0)) continue;
    const rest = groups.slice(items.length);
    if (free && (rest.at(-1) as { end: number }).end - rest[0].start < 15) continue; // the free talk is about a minute
    const cost = items.reduce((c, it, k) => c + Math.log((groups[k].end - groups[k].start) / expected(it)) ** 2, 0);
    if (!best || cost < best.cost - 1e-9) best = { gap, groups, cost };
  }
  if (!best) {
    throw new Error(`Found ${group(1.0).length} stretches of speech with gaps of 1 s or more, but the script needs ${items.length} sentences${free ? ' and the free talk' : ''}: `
      + 'was a sentence skipped, or the free talk left out? Mark the recording by hand (--marks).');
  }
  const { gap, groups } = best;
  const { at, extra, end } = align(groups.map((g) => g.end - g.start), items.map(expected), Boolean(free));
  const suspicious: string[] = [];
  const problems: string[] = [];
  const flag = (id: string, problem: string) => {
    if (!suspicious.includes(id)) suspicious.push(id);
    problems.push(problem);
  };
  const time = (sec: number) => `${Math.floor(sec / 60)}:${(sec % 60).toFixed(1).padStart(4, '0')}`;
  items.forEach((it, i) => { if (at[i] < 0) flag(it.id, `${it.id} looks skipped: no stretch of speech fits it.`); });
  for (const k of extra) {
    const before = items.filter((_, i) => at[i] >= 0 && at[i] < k).at(-1);
    const after = items.find((_, i) => at[i] > k);
    const near = before ?? after ?? items[0];
    flag(near.id, `Speech at ${time(groups[k].start)} fits no item${before ? ` (after ${before.id})` : ''}: a sentence split by a long pause, read twice, or another sound?`);
  }

  const marks: Mark[] = [{ id: script.find((i) => i.kind === 'silence')?.id ?? 'S', kind: 'silence', start: 0, end: Number((groups[0].start - 0.5).toFixed(3)) }];
  items.forEach((it, i) => {
    const k = at[i];
    if (k < 0) return;
    const g = groups[k];
    const lo = k ? (groups[k - 1].end + g.start) / 2 : g.start - 0.5;
    const hi = groups[k + 1] ? (g.end + groups[k + 1].start) / 2 : g.end + 1;
    const mark: Mark = { id: it.id, kind: it.kind, start: Number(Math.max(lo, g.start - 1).toFixed(3)), end: Number(Math.min(hi, g.end + 1).toFixed(3)), text: it.text, lang: it.lang };
    if (it.short) mark.short = true;
    marks.push(mark);
    const ratio = (g.end - g.start) / expected(it);
    if (ratio < 1 / 3 || ratio > 3) flag(it.id, `${it.id} lasts ${(g.end - g.start).toFixed(1)} s at ${time(g.start)}, far from the ${expected(it).toFixed(1)} s its words need: split, merged or skipped?`);
  });
  if (free && end > 0) {
    // The script asks for about 5 s of quiet before the free talk: a free talk that starts after a pause clearly shorter
    // than those between the sentences is probably part of it taken for the last sentence (one near the end skipped).
    const matched = at.filter((k) => k >= 0);
    const between = matched.slice(1).map((k, j) => groups[k].start - groups[matched[j]].end);
    const usual = percentile(between, 50);
    const before = groups[end].start - groups[end - 1].end;
    if (between.length >= 3 && before < usual - 0.5) {
      const lastItem = items[at.findLastIndex((k) => k >= 0)];
      flag(lastItem.id, `The free talk seems to start at ${time(groups[end].start)}, after ${before.toFixed(1)} s of quiet, less than between the sentences (${usual.toFixed(1)} s): `
        + `if a sentence near the end was skipped, ${lastItem.id} holds the start of the free talk.`);
    }
  }
  if (free) {
    const g = groups[end];
    marks.push({ id: free.id, kind: 'free', start: Number(Math.max(end ? (groups[end - 1].end + g.start) / 2 : 0, g.start - 1).toFixed(3)), end: Number((n * FRAME_SEC).toFixed(3)) });
  }
  return { marks, gapSec: gap, noiseDb, suspicious, problems };
}

/** Marks as Audacity labels (start, end, id; tab-separated), to look at them over the waveform and correct them. */
export const toLabels = (marks: Mark[]) => marks.map((m) => `${m.start.toFixed(3)}\t${m.end.toFixed(3)}\t${m.id}`).join('\n') + '\n';

/** Marks from a marks file: JSON (Mark[]) or Audacity labels; the text, language and kind come from the script by id. */
export function parseMarks(content: string, script: ScriptItem[]): Mark[] {
  const byId = new Map(script.map((i) => [i.id, i]));
  const raw: { id: string; start: number; end: number; text?: string }[] = content.trim().startsWith('[')
    ? JSON.parse(content)
    : content.trim().split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('\\')).map((l) => {
      const [start, end, id] = l.split('\t');
      return { id: (id ?? '').trim(), start: Number(start), end: Number(end) };
    });
  return raw.map((r) => {
    const item = byId.get(r.id);
    if (!item) throw new Error(`Unknown item "${r.id}" in the marks: the script's items are S, R1…R20, M1…M10, E1…E5 and F.`);
    if (!Number.isFinite(r.start) || !Number.isFinite(r.end) || r.end <= r.start) throw new Error(`Item ${r.id}: start and end must be seconds, start before end.`);
    const mark: Mark = { id: item.id, kind: item.kind, start: r.start, end: r.end };
    if (item.kind !== 'silence' && item.kind !== 'free') Object.assign(mark, { text: r.text ?? item.text, lang: item.lang });
    if (item.short) mark.short = true;
    return mark;
  }).sort((a, b) => a.start - b.start);
}

// ---------- the report ----------

const pct = (x: number | null) => (x === null ? '–' : `${(100 * x).toFixed(1)} %`);

/** The calibration as Markdown: levels, pace, the settings compared, the choice and the language. */
export function renderReport(r: CalibrationResult, { name }: { name: string }) {
  const row = (label: string, p: GridPoint) => `| ${label} | ${p.vadThreshold.toFixed(2)} | ${(p.silenceMs / 1000).toFixed(1)} s | ${(p.minSpeechMs / 1000).toFixed(2)} s | ${p.missed}${p.missedShort ? ` (${p.missedShort} short)` : ''} | ${p.cut} | ${p.merged} | ${p.falseSegments} | ${p.freeLines ? `${p.freeUnder1s} of ${p.freeLines}` : '–'} | ${pct(p.wer)} |`;
  const shown = [r.defaults, ...r.shortlist];
  if (!shown.some((p) => sameSettings(p, r.pick))) shown.push(r.pick);
  const label = (p: GridPoint) => [p === r.defaults && 'room', sameSettings(p, r.pick) && '**pick**'].filter(Boolean).join(', ') || 'candidate';
  const lang = r.language;
  return [
    `# Calibration: ${name}`,
    '',
    `${r.seconds.toFixed(0)} s of audio${r.model ? `, transcribed with ${r.model}` : ', not transcribed'}; ${r.at}.`,
    '',
    `**Gate G0 (#78): ${r.differs ? 'this person\'s own settings beat the room\'s' : 'the room\'s settings suit this person'}.**`,
    '',
    ...r.notes.map((n) => `- ${n}`),
    '',
    '## The mic and the voice',
    '',
    `- Noise: ${r.levels.noiseDb.toFixed(1)} dBFS; speech: ${r.levels.speechDb.toFixed(1)} dBFS, ${r.levels.speechAboveNoiseDb.toFixed(1)} dB above the noise.`,
    `- Pace: ${r.wordsPerSecond.toFixed(1)} words a second of speech.`,
    `- Pauses inside a sentence: 95 % under ${r.pauseP95Ms} ms, the longest ${r.pauseMaxMs} ms.`,
    '',
    '## Settings compared',
    '',
    '| | Threshold | Pause | Shortest speech | Missed | Cut | Merged | False lines | Free talk: lines under 1 s | WER |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...shown.map((p) => row(label(p), p)),
    '',
    `${r.grid.length} settings were replayed; the table shows the room's and the best ${r.shortlist.length}.`,
    ...(lang ? [
      '',
      '## Language',
      '',
      '| Part | Told Romanian | Told English |',
      '|---|---|---|',
      ...Object.entries(lang.byPart).map(([part, w]) => `| ${part} | ${pct(w.ro ?? null)} | ${pct(w.en ?? null)} |`),
      `| all | ${pct(lang.wer.ro ?? null)} | ${pct(lang.wer.en ?? null)} |`,
      '',
      `Each sentence told its better language: ${pct(lang.bestPerSentence)}. ${lang.reason}`,
    ] : []),
    ...(r.said ? [
      '',
      '## What the model wrote with the picked settings',
      '',
      ...Object.entries(r.said).map(([id, text]) => `- ${id}: ${text || '(nothing)'}`),
    ] : []),
    '',
  ].join('\n');
}
