// A speaker's calibration from the page (#83): the reading screens (/?calibrate) record the script and send the
// recording with their marks, to be analysed in the app (POST /calibrate, phase 2b) or saved into the calibration
// folder for `npm run calibrate` (POST /calibrate/recording, phase 2a; the result screen's Keep). This checks both,
// and saves. Nothing is analysed here: lib/calibrate.ts does that.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.ts';
import { SAMPLE_RATE, encodeWav } from './wav.ts';
import { parseMarks } from './calibrate.ts';
import { calibrationScript, MAX_SECONDS, MIN_READ, MIN_TALK_SEC } from './calibration-script.ts';
import { fileStamp } from './session.ts';
import type { CalibrationRefusal, Mark, SavedRecording } from '../types/calibration.ts';

/** The longest recording taken (MAX_SECONDS, lib/calibration-script.ts) in bytes of Float32 samples. */
export const MAX_BYTES = MAX_SECONDS * SAMPLE_RATE * 4;

/** A request the calibration routes refuse: the HTTP status, and the reason in the page's terms. */
export class Refusal extends Error {
  status: number;
  code: CalibrationRefusal['error'];
  constructor(status: number, code: CalibrationRefusal['error'], message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const bad = (message: string) => new Refusal(400, 'bad-request', message);

/** The body's samples: Float32, little-endian (every computer the app runs on), mono, 16 kHz. */
export function samplesOf(body: Buffer): Float32Array {
  if (!body.length || body.length % 4) throw bad('The recording must be 16 kHz mono Float32 samples.');
  const samples = new Float32Array(body.length / 4); // a copy: the body's bytes need not be 4-byte aligned
  new Uint8Array(samples.buffer).set(body);
  return samples;
}

/**
 * The page's marks (the X-Marks header: [{ id, start, end }], seconds of the recording), checked against the script and
 * the recording: items of this script (parseMarks), each once, inside the recording, and one read sentence at least.
 * Sorted by start, with kind, text and language from the script, as parseMarks gives them.
 */
export function checkMarks(header: string | undefined, { mixed, seconds }: { mixed: boolean; seconds: number }): Mark[] {
  if (!header) throw bad('The marks are missing (X-Marks).');
  let raw: unknown;
  try {
    raw = JSON.parse(header);
  } catch {
    throw bad('The marks are not JSON.');
  }
  if (!Array.isArray(raw) || !raw.every((m) => m && typeof m === 'object')) throw bad('The marks must be a list of { id, start, end }.');
  let marks: Mark[];
  try {
    // Only id, start and end: the script gives the words, so the page cannot change what a sentence is scored against.
    marks = parseMarks(JSON.stringify(raw.map(({ id, start, end }) => ({ id, start, end }))), calibrationScript({ mixed }));
  } catch (err: any) {
    throw bad(err.message);
  }
  const twice = marks.find((m, i) => marks.findIndex((o) => o.id === m.id) !== i);
  if (twice) throw bad(`Item ${twice.id} is marked twice.`);
  const outside = marks.find((m) => m.start < 0 || m.end > seconds + 0.05);
  if (outside) throw bad(`Item ${outside.id} (${outside.start}–${outside.end} s) is outside the recording (${seconds.toFixed(2)} s).`);
  if (!marks.some((m) => m.kind === 'read')) throw bad('The marks hold no read sentence.');
  return marks;
}

/**
 * Why marks that passed checkMarks are still too little to calibrate on (POST /calibrate answers 422): fewer than
 * MIN_READ read sentences, or under MIN_TALK_SEC of free talk (or none). Null when there is enough.
 */
export function tooShort(marks: Mark[]): string | null {
  const read = marks.filter((m) => m.kind === 'read').length;
  if (read < MIN_READ) return `Only ${read} of the sentences ${read === 1 ? 'was' : 'were'} read: a calibration needs ${MIN_READ}.`;
  const talk = marks.find((m) => m.kind === 'free');
  const sec = talk ? talk.end - talk.start : 0;
  if (sec < MIN_TALK_SEC - 0.05) return `The free talk lasted ${Math.floor(sec)} s: a calibration needs ${MIN_TALK_SEC} s of it.`;
  return null;
}

/**
 * The person's name as part of a file name: letters, digits and dashes, at most 40 characters (never half of one: a
 * letter outside the BMP is two UTF-16 units), no dash at either end, also where the 40 cut it; empty when nothing is left.
 */
export function nameSlug(name: string) {
  const slug = name.normalize('NFC').trim().replace(/\s+/g, '-').replace(/[^\p{L}\p{N}-]/gu, '').replace(/-{2,}/g, '-');
  return [...slug].slice(0, 40).join('').replace(/^-+|-+$/g, '');
}

/** A path as a person types it in the app's folder: relative when it is inside it, quoted when it needs to be. */
function typed(file: string) {
  const rel = path.relative(ROOT, file);
  const shown = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file;
  return /^[\w./\\:-]+$/.test(shown) ? shown : `"${shown}"`;
}

/**
 * Saves the recording (a 16 kHz mono 16-bit WAV) and its marks ([{ id, start, end }], what `npm run calibrate --marks`
 * reads) as <stamp>[_name].wav and <stamp>[_name].marks.json in `dir`. A name already taken (two saves in the same
 * second) gets -2, -3, …: each file is created exclusively, so nothing is ever overwritten. A save that fails (a full
 * disk) leaves neither file behind.
 */
export function saveRecording(dir: string, { samples, marks, name = '', mixed = false, now = new Date() }:
  { samples: Float32Array; marks: Mark[]; name?: string; mixed?: boolean; now?: Date }): SavedRecording {
  fs.mkdirSync(dir, { recursive: true });
  const slug = nameSlug(name);
  const stamp = `${fileStamp(now)}${slug ? `_${slug}` : ''}`;
  const marksJson = `${JSON.stringify(marks.map(({ id, start, end }) => ({ id, start, end })), null, 2)}\n`;
  for (let n = 1; ; n++) {
    const base = path.join(dir, n > 1 ? `${stamp}-${n}` : stamp);
    const wav = `${base}.wav`;
    const marksFile = `${base}.marks.json`;
    try {
      fs.writeFileSync(wav, encodeWav(samples), { flag: 'wx' });
    } catch (err: any) {
      if (err.code === 'EEXIST') continue; // another recording's: left as it is
      try {
        fs.rmSync(wav, { force: true }); // this one's, written in part before the disk filled: no half recording stays
      } catch {} // the error worth reporting is the write's
      throw err;
    }
    try {
      fs.writeFileSync(marksFile, marksJson, { flag: 'wx' });
    } catch (err: any) {
      fs.rmSync(wav, { force: true }); // the name is another recording's (its marks are there), or the disk is full
      if (err.code === 'EEXIST') continue;
      throw err;
    }
    return {
      wav: typed(wav),
      marks: typed(marksFile),
      command: `npm run calibrate -- ${typed(wav)} --marks ${typed(marksFile)}${mixed ? ' --mixed' : ''}`,
    };
  }
}
