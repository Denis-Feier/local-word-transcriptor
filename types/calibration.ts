// A speaker's calibration (#78, phase 0): the read-aloud script, the marks a recording of it carries, the settings
// tried and what they did. lib/calibrate.ts analyses a recording; `npm run calibrate` runs it on a WAV. The page's
// reading screens (/?calibrate, phase 2a, #83) and the server's calibration routes share the shapes at the end; the
// server's POST /calibrate (phase 2) will share the rest.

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
  reason: string;
}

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

/** Why a calibration route refused a request: 403, 409, 400, 413, or 500 when the files could not be written. */
export interface CalibrationRefusal {
  error: 'forbidden' | 'busy' | 'bad-request' | 'too-large' | 'failed';
  message: string;
}
