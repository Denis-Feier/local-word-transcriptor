// A speaker's calibration (#78, phase 0): the read-aloud script, the marks a recording of it carries, the settings
// tried and what they did. lib/calibrate.ts analyses a recording; `npm run calibrate` runs it on a WAV. The page's
// reading screens (/?calibrate, phase 2a, #83) and the server's calibration routes share the shapes at the end: the
// recording saved for the command line, and the analysis in the app (POST /calibrate, phase 2b) that ends in a profile.

import type { ProfileRefusalCode } from './profile.ts';

/** The script's parts, in the order they are recorded. */
export type MarkKind = 'silence' | 'read' | 'mixed' | 'english' | 'free';

/** One item of the read-aloud script (lib/calibration-script.ts). */
export interface ScriptItem {
  /** 'S', 'R1'…'R20', 'M1'…, 'E1'…, 'F': how the item is named in a marks file and in Audacity labels. */
  id: string;
  kind: MarkKind;
  /** What the person reads; for silence and free talk, what the screen says. */
  text: string;
  /** The language of the text: 'ro' or 'en'. A mixed sentence is Romanian with English words. */
  lang: 'ro' | 'en';
  /** A short reply ('Da.', 'Exact.'): the item a high threshold or a long shortest-speech misses first. */
  short?: boolean;
}

/** Where one item of the script is in a recording, in seconds. A read item's span holds its speech and a little quiet around it. */
export interface Mark {
  id: string;
  kind: MarkKind;
  start: number;
  end: number;
  /** The words read (read, mixed and english marks); scored with lib/wer.ts. */
  text?: string;
  lang?: 'ro' | 'en';
  short?: boolean;
}

/** The settings a calibration tries and may recommend: a subset of the live settings (lib/tuning.ts). */
export interface CalibrationSettings {
  vadThreshold: number;
  silenceMs: number;
  minSpeechMs: number;
}

/** What one setting did to the recording, counted against the marks. */
export interface GridPoint extends CalibrationSettings {
  /** Read sentences cut into two or more lines. */
  cut: number;
  /** Lines that hold two read sentences or more. */
  merged: number;
  /** Read sentences with no line at all. */
  missed: number;
  /** Of them, short replies. */
  missedShort: number;
  /** Lines with no speech under them: in the silence, or between two items. */
  falseSegments: number;
  /** Lines in the free talk, and how many of them are under 1 s. */
  freeLines: number;
  freeUnder1s: number;
  /** Word error rate on the read Romanian sentences (0.062 = 6.2 %); null when nothing was transcribed. */
  wer: number | null;
  /** The lines, in seconds of the recording. */
  lines: { start: number; end: number }[];
}

/** How a mic heard the person, from the silence part and the read part. */
export interface CalibrationLevels {
  /** dBFS: the 20th percentile of the 32 ms frame levels over the silence, as the crosstalk gate measures noise. */
  noiseDb: number;
  /** dBFS: the median frame level where the detector heard speech in the read part. */
  speechDb: number;
  speechAboveNoiseDb: number;
}

/** The language part (mixed and English sentences), told each language; Auto needs #73. */
export interface LanguageReport {
  /** WER per language told, over the read, mixed and English sentences together. */
  wer: Partial<Record<'ro' | 'en', number>>;
  /** The same per part. */
  byPart: Partial<Record<'read' | 'mixed' | 'english', Partial<Record<'ro' | 'en', number>>>>;
  /** If each sentence were told its better language (what Auto could reach at best). */
  bestPerSentence: number;
  pick: 'ro' | 'en' | 'auto';
  /** The reason as a code, worded by the page in either language; reason is the command line's English sentence. */
  code: 'ro-as-good' | 'en-better' | 'auto-helps';
  reason: string;
}

/**
 * What a calibration found, as a code and its numbers: the page words each one in Romanian or English (the English
 * notes stay for the command line's report). The same findings as the notes, in the same order.
 */
export type Finding =
  /** The pick beats the room's settings: what it saves against them (WER in points: 5.3 for 5.3 %). */
  | { code: 'own'; missed: number; cut: number; merged: number; werPoints: number }
  /** The room's settings suit this person. */
  | { code: 'room-suits' }
  /** The setting that came closest, and why it was not enough (details only). */
  | { code: 'closest'; settings: CalibrationSettings; sentences: number; werPoints: number }
  /** No setting hears this many short replies. */
  | { code: 'short-unheard'; n: number }
  /** A higher threshold hears more short replies, but at a cost (details only). */
  | { code: 'more-short-at-cost'; threshold: number; more: number }
  /** The picked pause is under this person's pauses inside a sentence plus 100 ms. */
  | { code: 'pause-under-own'; silenceMs: number; p95: number }
  /** The voice is less than 15 dB above the mic's noise. */
  | { code: 'quiet-voice'; db: number }
  /** Nothing was transcribed: no model was given (the app: none loaded), or the model in use is the cloud one. */
  | { code: 'no-model' }
  | { code: 'cloud-model' }
  /** Read sentences whose text is far from the script (60 % of the words wrong or more). */
  | { code: 'far'; ids: string[] };

/** What `calibrate()` returns: the measurements, every setting tried, and the recommendation. */
export interface CalibrationResult {
  at: string;
  /** The model that transcribed the shortlist; null when nothing was transcribed. */
  model: string | null;
  seconds: number;
  levels: CalibrationLevels;
  /** Words per second of speech, over the read sentences. */
  wordsPerSecond: number;
  /** ms: 95 % of the pauses inside the read sentences are shorter. */
  pauseP95Ms: number;
  /** ms: the longest pause inside a read sentence. */
  pauseMaxMs: number;
  /** The room's settings (the Settings panel's values), and what they did. */
  defaults: GridPoint;
  /** Every setting tried (thresholds × pauses × shortest speech). */
  grid: GridPoint[];
  /** The settings transcribed: the room's and the best few of the grid. */
  shortlist: GridPoint[];
  /** The recommended settings: the room's when nothing beats them by enough. */
  pick: GridPoint;
  /** Whether the pick differs from the room's settings. */
  differs: boolean;
  /** Plain sentences on why: what the pick saves, or why the room's settings suit this person. */
  notes: string[];
  /** What the model wrote for each read item with the picked settings, told Romanian; null when nothing was transcribed. */
  said: Record<string, string> | null;
  language: LanguageReport | null;
  /** The notes as codes and numbers, for the page. */
  findings: Finding[];
  /** Read sentences whose text is far from the script (the model's text 60 % wrong or more): their marks may be off. */
  far: string[];
}

/** A step of the analysis, as the page's waiting screen shows it. */
export type CalibrationStage = 'detect' | 'replay' | 'transcribe' | 'language';

/** The counts of one setting, without its lines. */
export type CalibrationCounts = Pick<GridPoint, 'cut' | 'merged' | 'missed' | 'missedShort' | 'falseSegments'>;

/**
 * What the page's result screens need from a calibration (toSummary in lib/calibrate.ts): no grid, no lines, no text,
 * so it stays under 4 KB. 'own' when the pick differs from the room's settings.
 */
export interface CalibrationSummary {
  verdict: 'room' | 'own';
  room: CalibrationSettings;
  pick: CalibrationSettings;
  counts: { room: CalibrationCounts; pick: CalibrationCounts };
  /** Read sentences marked, and of them short replies: "short replies heard: 1 of 3 → 3 of 3". */
  read: number;
  shortRead: number;
  wer: { room: number | null; pick: number | null };
  levels: CalibrationLevels;
  pauseP95Ms: number;
  wordsPerSecond: number;
  findings: Finding[];
  far: string[];
  language: Pick<LanguageReport, 'pick' | 'code' | 'wer' | 'bestPerSentence'> | null;
  /** The model that transcribed (its id), or null when words were not measured. */
  model: string | null;
  /** How many settings were replayed, and how many of them transcribed (the room's included). */
  tried: number;
  transcribed: number;
  seconds: number;
  at: string;
}

// ---------- the reading screens and the server (phase 2a, #83) ----------

/** GET /calibrate/script: the script the page reads out, how long its two timed parts last, and the longest recording saved. */
export interface ScriptResponse {
  items: ScriptItem[];
  silenceSec: number;
  freeTalkSec: number;
  /** POST /calibrate/recording refuses a longer recording (413): the page stops before it gets there. */
  maxSec: number;
}

/** A mark as the page sends it (the X-Marks header of POST /calibrate/recording): the script names the rest. */
export interface MarkTimes {
  id: string;
  start: number;
  end: number;
}

/** POST /calibrate/recording saved the recording: the two files, and the command that analyses them. */
export interface SavedRecording {
  /** The WAV (16 kHz mono 16-bit) and the marks, as paths a person types: under the app's folder, relative to it. */
  wav: string;
  marks: string;
  /** `npm run calibrate -- <wav> --marks <marks>`, with --mixed when the mixed part was read. */
  command: string;
}

/**
 * Why a calibration route refused a request: 403, 409 (a meeting records, or another analysis runs), 400, 413, 422 when
 * too little was read to calibrate on, or 500 when the files could not be written.
 */
export interface CalibrationRefusal {
  /** busy: a meeting is being recorded; analysing: another calibration is being analysed. */
  error: 'forbidden' | 'busy' | 'analysing' | 'bad-request' | 'too-large' | 'too-short' | 'failed';
  message: string;
}

// ---------- the analysis in the app and its profile (phase 2b, #83 and the per-mic plan's step 5) ----------

/**
 * POST /calibrate answers in lines of JSON (application/x-ndjson): progress while it works, then one result or one
 * error. Cancelling is closing the request: the server then stops the analysis, and nothing is stored.
 */
export type CalibrationLine =
  /** First: the model that writes out the sentences (its label), or none, and whether that is because it is the cloud model. */
  | { type: 'start'; model: string | null; cloud: boolean }
  | { type: 'progress'; stage: CalibrationStage; done: number; total: number }
  | { type: 'result'; summary: CalibrationSummary }
  /** busy: a meeting started meanwhile; model: the speech model failed; failed: anything else. */
  | { type: 'error'; code: 'busy' | 'model' | 'model-changed' | 'failed'; message: string };

/** POST /calibrate/profile: a calibration saved as a profile, and given to a mic slot (0-based) when mic is a number. */
export interface CalibrationProfileRequest {
  name: string;
  settings: CalibrationSettings;
  mic: number | null;
  /** What the profile remembers of its calibration. */
  calibration: ProfileCalibration;
}

/** What a profile made by a calibration remembers of it (never audio). */
export interface ProfileCalibration {
  at: string;
  /** The mic slot (0-based) it was made on, or null. */
  mic: number | null;
  noiseDb: number;
  speechAboveNoiseDb: number;
  verdict: 'room' | 'own';
  model: string | null;
}

/** POST /calibrate/profile saved it: the profile's id and name, and the mic it was given to (then each mic has its own). */
export interface CalibrationProfileSaved {
  id: string;
  name: string;
  mic: number | null;
  /** The other mics' profiles from before, back because this save turned on each mic its own settings (else empty). */
  alsoOwn: { mic: number; name: string }[];
}

/** Why POST /calibrate/profile refused: the profile store's reasons (a name taken, too long…), another website, or a bad body. */
export interface CalibrationProfileRefusal {
  error: ProfileRefusalCode | 'forbidden' | 'bad-request';
  message: string;
}
