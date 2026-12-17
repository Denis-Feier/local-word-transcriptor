// A speaker's calibration (#78, phase 0): which speech-detection settings suit one person on their own mic, measured
// on a recording of the read-aloud script (lib/calibration-script.ts). It measures the mic's noise and the person's
// level, pace and pauses; runs the voice detector once per threshold; replays every threshold's speech flags through
// the app's own Segmenter at every pause and shortest speech in the grid, counting sentences cut in two, sentences
// merged, sentences and short replies missed, and lines with no speech under them; transcribes the room's settings and
// the best few with the model and scores them with lib/wer.ts; and recommends settings only where they beat the room's.
//
// `npm run calibrate` (scripts/calibrate.ts) runs it on a WAV. Nothing here opens a mic, stores audio or reads a
// profile; the recording stays where it is.
import { Segmenter } from './segmenter.ts';
import { FRAME } from './vad.ts';
import { SAMPLE_RATE } from './wav.ts';
import { editDistance, words } from './wer.ts';
import type { Detector, Frame } from '../types/audio.ts';
import type { CalibrationLevels, CalibrationResult, CalibrationSettings, GridPoint, LanguageReport, Mark, ScriptItem } from '../types/calibration.ts';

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
  preRollMs?: number;
  maxSegmentSec?: number;
  grid?: Partial<Grid>;
  /** At most this many settings besides the room's are transcribed (default: the best at each threshold). */
  shortlist?: number;
  now?: Date;
  log?(line: string): void;
}

const db = (rms: number) => (rms > 0 ? Math.max(FLOOR_DB, 20 * Math.log10(rms)) : FLOOR_DB);
const scripted = (m: Mark) => m.kind === 'read' || m.kind === 'mixed' || m.kind === 'english';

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

/**
 * Settings that may replace the room's: they miss no more short replies than the best of the grid does (none, when
 * any setting hears them all) and cut, merge and invent no more than the room's.
 */
export function eligible(p: GridPoint, defaults: GridPoint, fewestShortMissed: number) {
  return p.missedShort <= fewestShortMissed && p.cut <= defaults.cut && p.merged <= defaults.merged && p.falseSegments <= defaults.falseSegments;
}

/**
 * The choice: the lowest WER among the eligible settings (by the counts alone when nothing was transcribed); ties go by
 * rank(). It replaces the room's settings only if it saves at least one sentence (missed, cut or merged) or 0.5 WER
 * points.
 */
export function choose(defaults: GridPoint, candidates: GridPoint[], fewestShortMissed: number, byRank = rank(defaults)) {
  const pool = [defaults, ...candidates.filter((p) => eligible(p, defaults, fewestShortMissed))];
  const transcribed = pool.every((p) => p.wer !== null);
  const best = [...pool].sort((a, b) => (transcribed ? (a.wer as number) - (b.wer as number) : 0) || byRank(a, b))[0];
  const savedSentences = errors(defaults) - errors(best);
  const savedWer = transcribed ? (defaults.wer as number) - (best.wer as number) : 0;
  const differs = !sameSettings(best, defaults) && (savedSentences >= 1 || savedWer >= MIN_WER_GAIN - 1e-9);
  return { pick: differs ? best : defaults, differs, savedSentences, savedWer, best };
}

/**
 * The same settings with some of them put back to the room's, fewest changes first: a profile changes only what this
 * person needs (a pause of 1.1 s, say, and the room's threshold).
 */
export function fewerChanges(best: CalibrationSettings, room: CalibrationSettings): CalibrationSettings[] {
  const keys = (['vadThreshold', 'silenceMs', 'minSpeechMs'] as const).filter((k) => best[k] !== room[k]);
  const out: { s: CalibrationSettings; changed: number }[] = [];
  for (let mask = 1; mask < 1 << keys.length; mask++) { // a non-empty set of keys put back
    const s = { ...best };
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

/** Each scripted mark's reference and what the lines assigned to it say. */
async function hypotheses(samples: Float32Array, lines: { start: number; end: number }[], marks: Mark[], transcribe: Transcribe,
  language: 'ro' | 'en', cache: Map<string, string>) {
  const out = new Map<string, string[]>(marks.filter(scripted).map((m) => [m.id, []]));
  for (const { line, mark } of assign(lines, marks)) {
    if (!mark || !out.has(mark.id)) continue;
    const key = `${language}:${Math.round(line.start / FRAME_SEC)}:${Math.round(line.end / FRAME_SEC)}`;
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
  let reason = pick === 'ro' ? 'Romanian is as good or better over all the sentences.' : 'English is better over all the sentences.';
  if (pick === 'ro' && english && english.ro !== undefined && english.en !== undefined && english.ro - english.en >= 0.1 && wer.ro - bestPerSentence >= MIN_WER_GAIN) {
    pick = 'auto';
    reason = `The English sentences come out ${(100 * (english.ro - english.en)).toFixed(1)} points better told English, and Auto could bring the whole script from ${(100 * wer.ro).toFixed(1)} to ${(100 * bestPerSentence).toFixed(1)} % at best: a case for Auto (#73). Until then, Romanian.`;
  }
  return { wer, byPart, bestPerSentence, pick, reason };
}

/** The whole calibration of one recording. */
export async function calibrate(samples: Float32Array, marks: Mark[], options: CalibrateOptions): Promise<CalibrationResult> {
  const { defaults: room, transcribe = null, model = null, preRollMs = 300, maxSegmentSec = 20, log = () => {} } = options;
  const grid = { ...GRID, ...options.grid };
  const timing = { preRollMs, maxSegmentSec };
  if (!marks.some(scripted)) throw new Error('The marks have no read sentence: nothing to calibrate on.');

  // 1. One detector run per threshold (the room's included).
  const { rms, db: dbs } = frameLevels(samples);
  const thresholds = [...new Set([...grid.thresholds, room.vadThreshold])].sort((a, b) => a - b);
  const flags = new Map<number, Uint8Array>();
  for (const threshold of thresholds) {
    const detector = options.detector(threshold);
    try {
      flags.set(threshold, speechFlags(samples, detector, rms));
    } finally {
      detector.release?.();
    }
  }
  log(`Voice detector run at ${thresholds.length} thresholds.`);

  // 2. Every setting of the grid, replayed and counted.
  const points: GridPoint[] = [];
  for (const vadThreshold of grid.thresholds) {
    for (const silenceMs of grid.pausesMs) {
      for (const minSpeechMs of grid.minSpeechMs) {
        const s = { vadThreshold, silenceMs, minSpeechMs };
        points.push(score(replay(flags.get(vadThreshold) as Uint8Array, s, timing), marks, s));
      }
    }
  }
  const defaults = points.find((p) => sameSettings(p, room)) ?? score(replay(flags.get(room.vadThreshold) as Uint8Array, room, timing), marks, room);
  const fewestShortMissed = Math.min(defaults.missedShort, ...points.map((p) => p.missedShort));
  log(`${points.length} settings replayed.`);

  // 3. The shortlist: the room's settings and the best eligible setting at each threshold, transcribed and scored.
  const safe = new Map(thresholds.map((t) => [t, pausesInside(flags.get(t) as Uint8Array, marks).p95 + 100]));
  const byRank = rank(room, (t) => safe.get(t) ?? 0);
  const shortlist = shortlistOf(points, defaults, fewestShortMissed, byRank).slice(0, options.shortlist ?? Infinity);
  const cache = new Map<string, string>();
  const romanian = marks.filter((m) => m.kind === 'read');
  const scoreWer = async (p: GridPoint) => {
    if (transcribe && p.wer === null) p.wer = corpusWer(romanian, await hypotheses(samples, p.lines, marks, transcribe, 'ro', cache));
  };
  for (const p of [defaults, ...shortlist]) await scoreWer(p);
  if (transcribe) log(`${1 + shortlist.length} settings transcribed (${cache.size} lines).`);

  // 4. The choice: the best setting, then as few changes from the room's as do as well.
  const chosen = choose(defaults, shortlist, fewestShortMissed, byRank);
  let { pick } = chosen;
  const { differs, best } = chosen;
  if (differs) {
    const key = (s: CalibrationSettings) => `${s.vadThreshold}/${s.silenceMs}/${s.minSpeechMs}`;
    const byKey = new Map(points.map((p) => [key(p), p]));
    for (const s of fewerChanges(best, room)) {
      const v = byKey.get(key(s)) ?? score(replay(flags.get(s.vadThreshold) as Uint8Array, s, timing), marks, s);
      if (!eligible(v, defaults, fewestShortMissed) || errors(v) > errors(best) || v.falseSegments > best.falseSegments || v.missedShort > best.missedShort) continue;
      await scoreWer(v);
      if (v.wer !== null && best.wer !== null && v.wer > best.wer + 1e-9) continue;
      pick = v;
      if (!shortlist.includes(v)) shortlist.push(v);
      break;
    }
  }
  const savedSentences = errors(defaults) - errors(pick);
  const savedWer = pick.wer !== null && defaults.wer !== null ? defaults.wer - pick.wer : 0;
  const pauses = pausesInside(flags.get(pick.vadThreshold) as Uint8Array, marks);
  const levels = measureLevels(dbs, flags.get(room.vadThreshold) as Uint8Array, marks);
  const notes: string[] = [];
  const fmt = (s: CalibrationSettings) => `threshold ${s.vadThreshold.toFixed(2)}, pause ${(s.silenceMs / 1000).toFixed(1)} s, shortest speech ${(s.minSpeechMs / 1000).toFixed(2)} s`;
  if (differs) {
    const saved = [
      defaults.missed - pick.missed > 0 && `${defaults.missed - pick.missed} sentence(s) missed`,
      defaults.cut - pick.cut > 0 && `${defaults.cut - pick.cut} cut in two`,
      defaults.merged - pick.merged > 0 && `${defaults.merged - pick.merged} merged`,
      savedWer >= MIN_WER_GAIN - 1e-9 && `${(100 * savedWer).toFixed(1)} WER points`,
    ].filter(Boolean);
    notes.push(`Recommended: ${fmt(pick)}. Against the room's settings (${fmt(room)}) it saves ${saved.join(', ') || 'missed short replies'}.`);
  } else {
    notes.push(`The room's settings suit this person (${fmt(room)}): no setting saves a sentence${transcribe ? ' or 0.5 WER points' : ''}.`);
    const near = { sentences: errors(defaults) - errors(best), wer: best.wer !== null && defaults.wer !== null ? defaults.wer - best.wer : 0 };
    if (!sameSettings(best, defaults) && (near.sentences > 0 || near.wer > 0)) {
      notes.push(`The closest was ${fmt(best)}: ${near.sentences} sentence(s)${transcribe ? `, ${(100 * near.wer).toFixed(1)} WER points` : ''}, too little to change.`);
    }
  }
  if (fewestShortMissed > 0) notes.push(`No setting hears ${fewestShortMissed === 1 ? 'one short reply' : `${fewestShortMissed} short replies`}: check the recording there.`);
  if (pauses.p95 && pick.silenceMs < pauses.p95 + 100) {
    notes.push(`The pause setting (${pick.silenceMs} ms) is under this person's pauses inside a sentence (95 % under ${pauses.p95} ms) plus 100 ms: some sentences may be cut in a real meeting.`);
  }
  if (levels.speechAboveNoiseDb < 15) notes.push(`Speech is only ${levels.speechAboveNoiseDb.toFixed(0)} dB above this mic's noise: the mic may be too far from the person.`);
  if (!transcribe) notes.push('Nothing was transcribed (no model), so the pick goes by the counts alone.');

  const said = transcribe ? Object.fromEntries(await hypotheses(samples, pick.lines, marks, transcribe, 'ro', cache)) : null;
  const language = transcribe ? await languageReport(samples, pick.lines, marks, transcribe, cache) : null;
  if (language) notes.push(`Language: ${language.pick === 'auto' ? 'Auto' : language.pick === 'ro' ? 'Romanian' : 'English'}. ${language.reason}`);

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
  };
}

// ---------- finding the script in a recording made without the page (npm run calibrate without --marks) ----------

export interface AutoMarks {
  marks: Mark[];
  /** Two items are told apart by a quiet gap at least this long (s). */
  gapSec: number;
  noiseDb: number;
  /** Items whose length is far from what their words need: probably split, merged or skipped; check them. */
  suspicious: string[];
}

/**
 * The script's items in a recording made by reading it aloud (printableScript): 10 s of quiet, the sentences with a
 * few seconds between them, then free talk. Speech is found by level alone (12 dB or so above the quiet part's noise),
 * independent of the voice detector being measured; the gap that tells two items apart is the one (1.0 to 3.0 s)
 * whose items' lengths best fit their words. Throws when the recording does not hold the script.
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
  const marks: Mark[] = [{ id: script.find((i) => i.kind === 'silence')?.id ?? 'S', kind: 'silence', start: 0, end: Number((groups[0].start - 0.5).toFixed(3)) }];
  const suspicious: string[] = [];
  items.forEach((it, k) => {
    const g = groups[k];
    const lo = k ? (groups[k - 1].end + g.start) / 2 : g.start - 0.5;
    const hi = (g.end + groups[k + 1].start) / 2;
    const mark: Mark = { id: it.id, kind: it.kind, start: Number(Math.max(lo, g.start - 1).toFixed(3)), end: Number(Math.min(hi, g.end + 1).toFixed(3)), text: it.text, lang: it.lang };
    if (it.short) mark.short = true;
    marks.push(mark);
    const ratio = (g.end - g.start) / expected(it);
    if (ratio < 1 / 3 || ratio > 3) suspicious.push(it.id);
  });
  if (free) {
    const g = groups[items.length];
    marks.push({ id: free.id, kind: 'free', start: Number(Math.max((groups[items.length - 1].end + g.start) / 2, g.start - 1).toFixed(3)), end: Number((n * FRAME_SEC).toFixed(3)) });
  }
  return { marks, gapSec: gap, noiseDb, suspicious };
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
