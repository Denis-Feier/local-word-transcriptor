import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Segmenter } from './segmenter.ts';
import { createDetector, FRAME, vadPool } from './vad.ts';
import { CrosstalkGate, noiseFloor } from './crosstalk.ts';
import { resultToText, contextTail } from './text.ts';
import { SteadyText } from './steady.ts';
import { sharedWords, comparedWords, words } from './wer.ts';
import { WavWriter, concatFloat32, SAMPLE_RATE } from './wav.ts';
import { spokenOrder } from '../web/order.ts';
import type { Config, VadConfig } from '../types/config.ts';
import type { ServerMessage } from '../types/protocol.ts';
import type { CurrentSegment, Frame, NoiseFloor, Segment } from '../types/audio.ts';
import type { SessionStream, StreamOptions, TimedResult, TranscribeOptions, TranscribeResult } from '../types/engine.ts';

/** What a session needs from the transcriber: the Transcriber, or a test's stand-in. */
export interface TranscriberLike {
  readonly supportsPrompt: boolean;
  /** Moving average of inference time; null before the first sentence. */
  avgMs: number | null;
  /** A throwaway live guess, only while the model is idle; null otherwise. */
  tryTranscribe(samples: Float32Array, opts?: TranscribeOptions): Promise<TranscribeResult> | null;
  transcribe(samples: Float32Array, opts?: TranscribeOptions): Promise<TimedResult>;
  stream?(opts?: StreamOptions): SessionStream | null;
}

/**
 * One mic's channel: its segmenter, the timing of its live guesses, and the sentence a streaming model is hearing
 * (`stream`, id `streamId`; `sentFrame` is the last frame index sent to it).
 */
type Channel = { mic: number; segmenter: Segmenter; lastPartialAt: number; partialWall: number; stream: SessionStream | null; streamId: number; sentFrame: number };
/**
 * A sentence from the moment it goes to the model: its times, then its text, model and time once transcribed, then
 * whether it was published and whether it turned out to be another mic's speech (`echo`). `own`: there is a voice of
 * its own mic's in it, so it cannot be another mic's speech (#hasOwnVoice).
 */
type Sentence = { id: number; mic: number; start: number; end: number; own: boolean; text: string; model?: string; ms?: number; published?: boolean; echo?: boolean };
/** A published line not yet in the .txt. */
type HeldLine = { id: number; start: number; line: string };
type AudioFile = { file: string; writer: WavWriter };

const MIN_PARTIAL_SEC = 0.6;
const MIN_OVERLAP_SEC = 0.5; // sentences on two mics overlapping less than this are just people taking turns
const SAME_WORDS = 0.5; // share of a line's words another mic must have caught too for the line to be a copy
const SAME_MIN = 2; // and at least this many words: a line with fewer is never a copy
const OTHER_SPEAKER = 0.5; // share of "Mic separation": a whole sentence another mic heard this much more clearly is the other person's
const PIECE_SLACK_SEC = 1.5; // how far off a word's moment, estimated from its place in a line, may be (pieceOf)
const ENDED_SEC = 0.15; // the other speaker's pause, right where a one-word line ends, that makes it their last word (#waiting)
const KEEP_SEC = 120; // published sentences are kept this long to compare later ones against
const BEHIND_SEC = 30; // tell the page once the oldest sentence waiting for the model ended this long ago (#9)
const CAUGHT_UP_SEC = 10; // and clear the warning once it is back within this
const BEHIND_STEP_SEC = 5; // while behind, update the page when the delay changes by this much
const REPORT_FRAMES = 312; // ~10 s: how often DEBUG logs what the crosstalk gate did

/**
 * A file as the page names it: from the folder the server runs in when it is in there (a server run by hand), else its
 * whole path, with ~ for the person's own folder. The desktop app keeps transcripts far from its own folder, and
 * "../../../../Users/ana/Documents/…" told nobody where they were (found by the tester, 2026-12-24).
 */
export function shownPath(file: string, { cwd = process.cwd(), home = os.homedir(), system = process.platform }: { cwd?: string; home?: string; system?: string } = {}) {
  const { relative, isAbsolute, join } = system === 'win32' ? path.win32 : path.posix;
  const inside = (folder: string, what = file) => {
    const from = relative(folder, what);
    return from && !from.startsWith('..') && !isAbsolute(from) ? from : null;
  };
  const here = inside(cwd, home) ? null : inside(cwd); // the Mac starts an app in "/", which everything is in
  const own = system === 'win32' ? null : inside(home); // Windows has no ~
  return here ?? (own ? join('~', own) : file);
}

export const fmtTime = (sec: number) => {
  const s = Math.floor(sec);
  const hh = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return hh ? `${hh}:${mm}:${ss}` : `${mm}:${ss}`;
};

export const fileStamp = (d: Date) => {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
};

/**
 * Claims a name in `dir` for a new transcript: `stamp`, or `stamp`-2, -3, … when that is taken. Stamps have whole
 * seconds, so they repeat: two recordings started in the same second (two tabs, or the desktop app and `npm start`,
 * which share transcripts/), Clear in the same second, the clock going back an hour at the end of summer time.
 * Creating the name's .txt exclusively ('wx') is the claim, so no two transcripts get one name, even from two servers.
 * A name with audio but no .txt (saved before this claim existed, or its .txt deleted) is skipped too.
 */
const NAME = /^\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d(-\d+)?$/; // what claimName() gives, and nothing that leaves the folder

function claimName(dir: string, stamp: string, maxMics: number) {
  for (let n = 1; ; n++) {
    const name = n > 1 ? `${stamp}-${n}` : stamp;
    const base = path.join(dir, name);
    try {
      fs.closeSync(fs.openSync(`${base}.txt`, 'wx'));
    } catch (err: any) {
      if (err.code === 'EEXIST') continue;
      throw err;
    }
    const wavs = [`${base}.wav`, ...Array.from({ length: maxMics }, (_, mic) => `${base}-mic${mic + 1}.wav`)];
    if (!wavs.some((file) => fs.existsSync(file))) return name;
    fs.rmSync(`${base}.txt`); // that audio is another recording's: leave the name to it
  }
}

/**
 * Adds `text` to the end of `file`, whole or not at all. A disk that fills up takes part of a write without an error and
 * fails the rest (ENOSPC); that part is cut off again, so the file only ever has whole lines. Opened for writing rather
 * than appending, because Windows cuts a file only through a handle that may write anywhere in it.
 */
function appendWhole(file: string, text: string) {
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT);
  try {
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.from(text);
    let written = 0;
    try {
      while (written < buf.length) {
        const n = fs.writeSync(fd, buf, written, buf.length - written, size + written);
        if (n === 0) throw new Error('the disk took no more data'); // never loop forever
        written += n;
      }
    } catch (err) {
      if (written) {
        try {
          fs.ftruncateSync(fd, size);
        } catch {
          // the drive is gone, and the file with it
        }
      }
      throw err;
    }
  } finally {
    fs.closeSync(fd);
  }
}

const overlap = (a: { start: number; end: number }, b: { start: number; end: number }) => Math.min(a.end, b.end) - Math.max(a.start, b.start);

/**
 * The mics' noise levels of transcripts whose connection closed, for the connection that resumes them (#44): after a
 * network drop the page reconnects within seconds, in the same room with the same mics, and a gate that had to learn the
 * levels again could only compare raw volume until the next long pause, so the louder mic took the next sentences. By
 * the transcript's path; the newest KEPT_FLOORS, a few kB each.
 */
const KEPT_FLOORS = 32;
/** floors: by mic, as the mics were when the connection closed; devices, deviceFloors: as Session has them (setDevices). */
type KeptFloors = { floors: NoiseFloor[]; devices: number[]; deviceFloors: Map<number, NoiseFloor> };
const keptFloors = new Map<string, KeptFloors>();

function keepFloors(key: string, floors: KeptFloors) {
  keptFloors.delete(key);
  keptFloors.set(key, floors);
  if (keptFloors.size > KEPT_FLOORS) keptFloors.delete(keptFloors.keys().next().value as string); // not empty here
}

const MAX_DEVICES = 256; // device numbers a page may use (Session.setDevices): far more than the mics of any computer

function takeFloors(key: string) {
  const floors = keptFloors.get(key);
  keptFloors.delete(key);
  return floors;
}

/**
 * The line `seg` is a piece of `lines` (another mic's, in order): all of its words, word for word, said there at the
 * same moment, give or take PIECE_SLACK_SEC, and they have more to say (issue #46). The last word of a sentence can
 * reach a far mic almost as clearly as the near one and become a line there ("curățenie.", "în octombrie."); with
 * one word in common, sharing words is not enough to tell it from a reply that happens to repeat a word of a sentence
 * being said, nor from "Da." with one word of the other person's sentence before it. The model gives no times, so a
 * word's moment is estimated from its place in its line.
 */
function pieceOf(seg: { text: string; start: number; end: number }, lines: { text: string; start: number; end: number }[]) {
  const mine = words(seg.text, { diacritics: false });
  const theirs = lines.flatMap(({ text, start, end }) => {
    const ws = words(text, { diacritics: false });
    const total = ws.reduce((n, w) => n + w.length + 1, 0);
    let at = 0;
    return ws.map((w) => {
      const t = start + ((at + (w.length + 1) / 2) / total) * (end - start);
      at += w.length + 1;
      return { w, t };
    });
  });
  if (!mine.length || theirs.length <= mine.length) return false;
  return theirs.some((_, k) => mine.every((w, i) => theirs[k + i]?.w === w)
    && theirs[k].t <= seg.end + PIECE_SLACK_SEC && theirs[k + mine.length - 1].t >= seg.start - PIECE_SLACK_SEC);
}

/**
 * One browser connection: receives 16 kHz Float32 audio from one or more mics, segments each mic into utterances,
 * sends rolling live guesses while someone speaks and a final transcript after each pause.
 * Final lines go to transcripts/<stamp>.txt; with "save audio" on, the audio goes to <stamp>.wav (one file per mic).
 * The .txt is created with the transcript's first file, so it is empty until the first line: it claims the name.
 */
export class Session {
  send: (msg: ServerMessage) => void;
  transcriber: TranscriberLike;
  config: Config;
  transcript: string;
  finalized: Set<number>;
  finalsPending: number;
  stamp: string | null;
  textFile: string | null;
  unsaved: string[];
  held: HeldLine[];
  textErrorSent: boolean;
  stopped: boolean;
  heard: boolean;
  resumed: boolean;
  saveAudio: boolean;
  steadyLive: boolean;
  steady: Map<number, SteadyText>;
  audioFiles: (AudioFile | undefined)[];
  nextId: number;
  mics: Channel[];
  gate: CrosstalkGate | null;
  floors: NoiseFloor[];
  devices: number[];
  deviceFloors: Map<number, NoiseFloor>;
  transcribing: Map<number, Sentence>;
  done: Sentence[];
  behindSec: number;
  closed: boolean;
  /** A mic's voice-detection settings, read on every use: its profile's, or the room's (config.vad). */
  vadFor: (mic: number) => VadConfig;
  /** A mic's model, read for every sentence: its profile's, or the room's (`transcriber`). */
  transcriberFor: (mic: number) => TranscriberLike;
  /** Per model: its sentences waiting for their text, and whether it is making a live guess now. */
  #finals: Map<TranscriberLike, number>;
  #guessing: Set<TranscriberLike>;

  /**
   * vadFor and transcriberFor: each mic's settings and model when mics can have their own (per-mic profiles); without
   * them every mic has config.vad and `transcriber`.
   */
  constructor({ send, transcriber, config, vadFor, transcriberFor }: { send: (msg: ServerMessage) => void; transcriber: TranscriberLike; config: Config; vadFor?: (mic: number) => VadConfig; transcriberFor?: (mic: number) => TranscriberLike }) {
    this.send = send;
    this.transcriber = transcriber;
    this.config = config;
    this.vadFor = vadFor ?? (() => this.config.vad);
    this.transcriberFor = transcriberFor ?? (() => this.transcriber);
    this.transcript = '';
    this.finalized = new Set();
    this.finalsPending = 0; // on every model
    this.#finals = new Map();
    this.#guessing = new Set();
    this.stamp = null;
    this.textFile = null;
    this.unsaved = []; // lines the disk had no room for yet, oldest first
    this.held = []; // published lines not yet in the .txt, waiting for sentences spoken earlier
    this.textErrorSent = false; // the page knows the transcript cannot be saved, and no save has worked since
    this.stopped = false; // Stop pressed: the next audio is a new recording
    this.heard = false; // audio has come: too late to resume
    this.resumed = false; // continuing another connection's transcript: its WAVs are carried on, not refused
    this.saveAudio = false;
    this.steadyLive = true; // Steady live text (#26): show a live word only once two guesses agree
    this.steady = new Map(); // sentence id -> SteadyText, while its live text is shown
    this.audioFiles = []; // per mic
    this.nextId = 1; // shared by all mics, so ids follow the order people started speaking
    this.mics = []; // per mic
    this.gate = null; // with several mics: decides which mic each bit of speech belongs to
    this.floors = []; // each mic's background noise as the gate learned it, kept when the mics change or the page reconnects
    this.devices = []; // the device each mic holds, as the page numbers them (setDevices); empty: not told, levels go by position
    this.deviceFloors = new Map(); // device -> its noise level, also of the devices that are not chosen now
    this.transcribing = new Map(); // id -> the sentence waiting for the model
    this.done = []; // transcribed sentences, until published and then for KEEP_SEC
    this.behindSec = 0; // the delay last reported to the page (0: not behind)
    this.closed = false;
    this.#layout(1);
  }

  get detector() {
    return this.mics[0].segmenter.detector.name;
  }

  /** Audio of `count` mics, one after the other, all covering the same moment. */
  audio(samples: Float32Array, count = 1) {
    // After close() (e.g. while the server drains on Ctrl+C the page keeps sending) the voice detectors belong to
    // the pool again, and saving would reopen the WAVs and wipe them.
    if (this.closed) return;
    this.heard = true;
    if (this.stopped) {
      // Start hides the page's errors: a transcript that still cannot be saved is reported again.
      this.stopped = false;
      this.textErrorSent = false;
    }
    if (count !== this.mics.length) this.#layout(count);
    const length = samples.length / count;
    const chunks = this.mics.map((_, mic) => samples.subarray(mic * length, (mic + 1) * length));
    if (this.saveAudio) this.#saveAudio(chunks);
    if (this.gate) {
      const frames = this.mics.map(({ segmenter }, mic) => segmenter.analyze(chunks[mic]));
      for (let i = 0; i < frames[0].length; i++) this.#feed(this.gate.push(frames.map((f) => f[i])));
      // A line of one word may stop waiting once the other mic's speaker goes on talking (#waiting).
      if (this.done.some((seg) => !seg.published)) this.#settle();
      if (process.env.DEBUG && frames[0].length && (frames[0].at(-1) as Frame).index % REPORT_FRAMES < frames[0].length) {
        console.log(`[mics] ${this.gate.report()}`);
      }
    } else {
      this.mics[0].segmenter.push(chunks[0]);
    }
    this.#writeHeld(); // the sentence a line waited for may have come to nothing just now (#writeHeld)
    this.#feedStreams();
    this.#maybePartial();
    this.#checkBehind();
  }

  /**
   * Speech-detection settings changed (the Settings panel, a mic's profile): apply them without restarting. A spare
   * voice detector whose threshold no mic is set to any more would never be handed out again, so it is let go (#4);
   * every session reads the same settings, so any of them can say which thresholds are still wanted.
   */
  retune() {
    for (const { mic, segmenter } of this.mics) {
      const vad = this.vadFor(mic);
      segmenter.setTiming(vad);
      segmenter.detector.setThreshold?.(vad.sileroThreshold);
    }
    this.gate?.setMargin(this.config.crosstalkDb);
    const slots = Array.from({ length: Math.max(this.config.maxMics, this.mics.length) }, (_, mic) => this.vadFor(mic).sileroThreshold);
    vadPool.keep(this.config.vad.sileroModel, [this.config.vad.sileroThreshold, ...slots]);
  }

  /**
   * The page says which device each mic holds now (protocol.ts DevicesMessage), before that capture's first audio. A
   * mic's noise level belongs to its device, not to its position: with Mic 2 of four taken out, the page's Mic 3 and
   * Mic 4 become Mic 2 and Mic 3, and by position each would be judged by its neighbour's noise, and a device chosen
   * later in the free place by the noise of the one that was there, until some 1.3 s of quiet had replaced it. A device
   * seen for the first time has no level (CrosstalkGate.floorDb guesses until its first quiet frame). With no list in
   * force (a client that sent none so far), the list names the levels the mics have by position. A list that is none
   * (not whole numbers from 0, or a device twice: two picks the page cannot tell apart) ends the list in force, and
   * the levels go by position from there, which is all that is known then.
   */
  setDevices(mics: unknown) {
    if (this.closed) return;
    const now = this.#allFloors();
    this.devices.forEach((device, mic) => now[mic] && this.deviceFloors.set(device, now[mic])); // as learned so far
    const valid = Array.isArray(mics) && mics.length > 0 && mics.length <= MAX_DEVICES
      && mics.every((device) => Number.isInteger(device) && device >= 0 && device < MAX_DEVICES) && new Set(mics).size === mics.length;
    if (!valid) {
      this.floors = now;
      this.devices = [];
      return;
    }
    const list = mics as number[]; // whole numbers, each once, as checked
    if (!this.devices.length) list.forEach((device, mic) => now[mic] && this.deviceFloors.set(device, now[mic]));
    this.devices = list;
    this.floors = list.map((device) => this.#deviceFloor(device));
    // The same number of mics with another device in a place: no new gate follows, so this one learns about it here.
    const held = this.gate?.floors ?? [];
    for (let mic = 0; mic < Math.min(held.length, list.length); mic++) held[mic] = this.floors[mic];
  }

  #deviceFloor(device: number) {
    const known = this.deviceFloors.get(device);
    if (known) return known;
    const floor = noiseFloor();
    this.deviceFloors.set(device, floor);
    return floor;
  }

  setOptions({ saveAudio, steadyLive }: { saveAudio?: boolean; steadyLive?: boolean }) {
    if (saveAudio !== undefined) this.saveAudio = Boolean(saveAudio);
    if (steadyLive !== undefined && Boolean(steadyLive) !== this.steadyLive) {
      this.steadyLive = Boolean(steadyLive);
      this.steady.clear();
    }
  }

  /**
   * The page reconnected after the server restarted or the network dropped (#10): carry on its transcript. `name` is
   * the transcript it was saving to (none if nothing was saved yet), `samples` how much audio per mic it had sent, so
   * the clock goes on from there. Only before this connection's first audio; a name that is not an existing transcript
   * here, or that another open connection is writing, starts a new one as before. A reload sends nothing: the page is
   * empty again, and so is its new file. The mics' noise levels come along when this server heard the transcript last
   * (a network drop, not a restart), as they do when the mics change (#44). `others` are the other open connections.
   */
  resume({ name, samples }: { name?: string | null; samples?: number }, others: Session[] = []) {
    if (this.closed || this.heard) return;
    if (Number.isSafeInteger(samples) && (samples as number) > 0) {
      const sent = samples as number; // a safe integer, as checked
      for (const { segmenter } of this.mics) {
        segmenter.frameIndex = Math.floor(sent / FRAME);
        segmenter.leftover = new Float32Array(sent % FRAME);
      }
    }
    if (typeof name !== 'string' || !NAME.test(name) || this.stamp) return;
    if (others.some((s) => s !== this && s.stamp === name)) return;
    if (!fs.existsSync(path.join(this.config.transcriptsDir, `${name}.txt`))) return;
    this.stamp = name;
    this.resumed = true;
    // The levels as that connection had them, also of the devices that were not chosen when it closed: the page
    // numbers its devices the same on its next connection.
    const kept = takeFloors(path.join(this.config.transcriptsDir, name));
    if (kept) ({ floors: this.floors, devices: this.devices, deviceFloors: this.deviceFloors } = kept);
  }

  /** End the current utterances now (Stop pressed). */
  flush() {
    this.#endSpeech();
    this.#writeHeld();
    this.stopped = true;
    this.#saveLines(); // the disk may have room again
  }

  /** End the current utterances: Stop, or the number of mics changed. */
  #endSpeech() {
    this.gate?.drain().forEach((frames) => this.#feed(frames));
    for (const { segmenter } of this.mics) segmenter.flush();
  }

  /** Clear pressed: forget the context and start new transcript/audio files. */
  reset() {
    this.transcript = '';
    this.#closeFiles();
  }

  close() {
    if (this.closed) return; // the connection closing after a shutdown already closed it
    this.closed = true;
    this.send = () => {};
    this.flush(); // still transcribe and save the last utterance (and try once more the lines waiting for room)
    const floors = this.#allFloors();
    this.devices.forEach((device, mic) => floors[mic] && this.deviceFloors.set(device, floors[mic]));
    if (this.stamp && [...floors, ...this.deviceFloors.values()].some((floor) => floor.learned)) {
      keepFloors(path.join(this.config.transcriptsDir, this.stamp), { floors, devices: this.devices, deviceFloors: this.deviceFloors });
    }
    this.#releaseDetectors();
    for (const audio of this.audioFiles) audio?.writer.close();
    this.audioFiles = [];
  }

  /** The number of mics changed (or the session starts): finish what is being said, then start fresh. */
  #layout(count: number) {
    const startFrame = Math.max(0, ...this.mics.map(({ segmenter }) => segmenter.frameIndex));
    // Audio not yet cut into frames carries over, or the clock would fall behind by up to a frame per change.
    // A mic that was not there gets silence, so frame N is the same moment on every mic.
    const unframed = this.mics[0]?.segmenter.leftover.length ?? 0;
    const leftovers = this.mics.map(({ segmenter }) => segmenter.leftover);
    this.#endSpeech();
    this.#releaseDetectors(); // first, so the new mics get them back
    this.mics = Array.from({ length: count }, (_, mic) => this.#channel(mic, startFrame, leftovers[mic] ?? new Float32Array(unframed)));
    // The mics' noise levels carry over: learning them again needs a long pause, which a lively meeting may not have.
    // By device where the page said which is which (setDevices), or else by position.
    this.floors = this.devices.length ? this.devices.map((device) => this.#deviceFloor(device)) : this.#allFloors();
    this.gate = count > 1 ? new CrosstalkGate(count, this.config.crosstalkDb, this.floors) : null;
  }

  /**
   * Every mic's noise level as last learned: the gate's, and after them those of the mics that are not chosen now.
   * With three or four mics, the last one taken out and chosen again used to start without its level (the gate of the
   * mics that stayed had no place for it), and until the next long pause it took the others' speech for its own.
   */
  #allFloors() {
    return this.gate ? [...this.gate.floors, ...this.floors.slice(this.gate.floors.length)] : this.floors;
  }

  /** Give the mics' voice detectors back for reuse (#4): a dropped one keeps ~3 MB until V8 happens to collect it. */
  #releaseDetectors() {
    for (const { segmenter } of this.mics) segmenter.detector.release?.();
  }

  #channel(mic: number, startFrame: number, leftover: Float32Array): Channel {
    const ch = { mic, lastPartialAt: 0, partialWall: 0, stream: null, streamId: 0, sentFrame: -1 } as Channel; // the segmenter follows
    const discard = (id: number) => {
      if (ch.streamId === id) ch.stream?.cancel();
      ch.stream = null;
      this.#endLive(id);
      this.send({ type: 'final', mic, id, text: '' });
      this.#settle(); // a sentence on another mic may have been waiting for this one
    };
    const vad = this.vadFor(mic);
    ch.segmenter = new Segmenter({
      ...vad,
      detector: createDetector(vad),
      startFrame,
      leftover,
      newId: () => this.nextId++,
      onSpeechStart: (id) => {
        ch.lastPartialAt = 0;
        this.send({ type: 'vad', mic, speaking: true, id });
        this.#openStream(ch, id);
      },
      onSegment: (seg) => {
        this.send({ type: 'vad', mic, speaking: false, id: seg.id });
        const own = this.#hasOwnVoice(mic, seg);
        if (!own && this.#otherSpeaker(mic, seg)) discard(seg.id);
        else this.#finalize(mic, this.#withoutTheirs(mic, seg), own, this.#endStream(ch, seg.id));
      },
      onDiscard: (id) => {
        this.send({ type: 'vad', mic, speaking: false, id });
        discard(id);
      },
    });
    return ch;
  }

  /**
   * Somebody was talking into this mic whom the others hardly heard, so the sentence is not another mic's speech, or
   * not only: neither #otherSpeaker nor the copy check (#asClear) may drop it (CrosstalkGate.ownVoice). With one mic,
   * always.
   */
  #hasOwnVoice(mic: number, { id, start, end }: Segment) {
    if (!this.gate) return true;
    const own = this.gate.ownVoice(mic, start, end);
    if (process.env.DEBUG) console.log(`[voice #${id} mic ${mic + 1}] ${start.toFixed(1)}–${end.toFixed(1)} s: stands out ${own.toFixed(2)} (over 1 is its own person's), ${this.gate.deficit(mic, start, end).toFixed(1)} dB behind the clearest other mic`);
    return own > 1;
  }

  /**
   * With several mics: the whole sentence is the other person, heard through this mic. The gate decides moment by
   * moment, and on some sounds a far mic hears the other person only a few dB less clearly, so short stretches of
   * their speech get through and become 1–3-word lines (issue #3). Over the whole sentence the far mic still heard
   * that speech clearly less well than the other person's own mic did (by more than half of "Mic separation"), which
   * is what this checks before the model runs. Not asked for a sentence with a voice of this mic's own in it (#hasOwnVoice):
   * two people talking at once are both somebody's speech, however much louder one of them is. A reply too short to
   * tell (under ~0.4 s of speech), said softly while the other person talks, can still go with it. Two people at once,
   * heard by a third mic, count together (CrosstalkGate.deficit).
   */
  #otherSpeaker(mic: number, { id, start, end }: Segment) {
    if (!this.gate) return false;
    const deficit = this.gate.deficit(mic, start, end);
    const theirs = deficit > this.config.crosstalkDb * OTHER_SPEAKER;
    if (theirs && process.env.DEBUG) console.log(`[final #${id} mic ${mic + 1}] ${start.toFixed(1)}–${end.toFixed(1)} s not transcribed, another mic heard this speech ${deficit.toFixed(0)} dB more clearly`);
    return theirs;
  }

  /**
   * With several mics: the sentence without another person's speech before or after it. Someone stops, the person on
   * another mic goes on, and the gate lets through enough of their words on this mic to keep the sentence going (issue
   * #46); or this mic catches the end of another person's sentence, and its own person answers right then. Where that
   * part holds nothing that another mic did not hear better, and this mic heard it clearly more quietly than the
   * sentence itself (by more than half of "Mic separation"), it is cut off before the model runs
   * (CrosstalkGate.ownPart). A streaming model has heard it already.
   */
  #withoutTheirs(mic: number, seg: Segment): Segment {
    const { start, end } = this.gate?.ownPart(mic, seg.start, seg.end, this.config.crosstalkDb * OTHER_SPEAKER) ?? seg;
    if (start === seg.start && end === seg.end) return seg;
    if (process.env.DEBUG) console.log(`[final #${seg.id} mic ${mic + 1}] ${seg.start.toFixed(1)}–${seg.end.toFixed(1)} s cut to ${start.toFixed(1)}–${end.toFixed(1)} s, another mic heard the rest more clearly`);
    const at = (t: number) => Math.round((t - seg.start) * SAMPLE_RATE);
    return { ...seg, start, end, samples: seg.samples.subarray(at(start), at(end)) };
  }

  #feed(frames: Frame[] | null | undefined) {
    frames?.forEach((frame, mic) => this.mics[mic].segmenter.feed(frame));
  }

  /** A streaming model (ElevenLabs) hears each sentence while it is spoken; its live text replaces the guesses. */
  #openStream(ch: Channel, id: number) {
    const { start } = ch.segmenter.current() as CurrentSegment; // the sentence just started
    ch.stream = this.transcriberFor(ch.mic).stream?.({
      prompt: this.#prompt(this.transcriberFor(ch.mic)),
      onPartial: (raw) => {
        const text = resultToText({ text: raw });
        if (text && !this.finalized.has(id)) this.#partial(ch.mic, id, start, text);
      },
    }) ?? null;
    ch.streamId = id;
  }

  #feedStreams() {
    for (const ch of this.mics) {
      const cur = ch.segmenter.current();
      if (ch.stream && cur?.id === ch.streamId) this.#sendFrames(ch, ch.stream, cur.frames, cur.settled);
    }
  }

  /**
   * Send a sentence its frames up to `end` that it has not had; the cloud bills every second it gets. A frame is sent
   * once, ever: the end of the last sentence (kept as this one's lead-in) and speech after a split point already went
   * out. The pause that ends a sentence is not sent (`settled`), the same audio a local model would get.
   */
  #sendFrames(ch: Channel, stream: SessionStream, frames: Frame[], end: number) {
    let from = end;
    while (from > 0 && frames[from - 1].index > ch.sentFrame) from--;
    if (from === end) return;
    stream.push(concatFloat32(frames.slice(from, end).map((f) => f.samples)));
    ch.sentFrame = frames[end - 1].index;
  }

  /** The sentence ended: send it the rest of its audio. Null when it has no stream, or lost it (sent whole instead). */
  #endStream(ch: Channel, id: number): SessionStream | null {
    const { stream } = ch;
    if (!stream || ch.streamId !== id) return null;
    ch.stream = null;
    if (!stream.live()) return null; // the model was switched, or the connection failed, mid-sentence
    const { frames, settled } = ch.segmenter.current() as CurrentSegment; // during onSegment the sentence that ended is still current
    this.#sendFrames(ch, stream, frames, settled);
    return stream;
  }

  /** Seconds of audio this session has received so far. */
  #clock() {
    return (Math.max(...this.mics.map(({ segmenter }) => segmenter.frameIndex)) * FRAME) / SAMPLE_RATE;
  }

  /**
   * A model slower than the talk queues every sentence (none is dropped), so lines come later and later. Tell the
   * page when the oldest sentence still waiting for the model ended more than BEHIND_SEC ago, and when it catches up.
   */
  #checkBehind() {
    let oldest = Infinity;
    for (const seg of this.transcribing.values()) oldest = Math.min(oldest, seg.end);
    const behind = oldest === Infinity ? 0 : Math.max(0, this.#clock() - oldest);
    const seconds = Math.round(behind);
    if (!this.behindSec) {
      if (behind <= BEHIND_SEC) return;
    } else if (behind < CAUGHT_UP_SEC) {
      this.behindSec = 0;
      return this.send({ type: 'behind', seconds: 0 });
    } else if (Math.abs(seconds - this.behindSec) < BEHIND_STEP_SEC) {
      return;
    }
    this.behindSec = seconds;
    this.send({ type: 'behind', seconds });
  }

  /** The transcript so far (the end of it), for a model that takes the previous text. */
  #prompt(model: TranscriberLike) {
    if (!model.supportsPrompt) return '';
    return this.transcript ? contextTail(this.transcript) : this.config.whisper.initialPrompt;
  }

  /** A live guess is being made, on any model. */
  get partialBusy() {
    return this.#guessing.size > 0;
  }

  #partialInterval(model: TranscriberLike) {
    // Slow models get fewer live guesses so they don't delay the final text.
    const avg = model.avgMs ?? 0;
    return Math.max(this.config.partialEverySec, (2 * avg) / 1000);
  }

  /**
   * Live guesses: one at a time on a model, and none while it has a sentence to finish. Mics on the same model take
   * turns, the one whose live text is oldest first; mics on different models each get theirs from their own model.
   */
  #maybePartial() {
    const due = this.mics
      .map((ch) => ({ ch, cur: ch.segmenter.current(), model: this.transcriberFor(ch.mic) }))
      .filter(({ ch, cur, model }) => !this.#guessing.has(model) && !this.#finals.get(model)
        && cur && cur.duration >= MIN_PARTIAL_SEC && cur.duration - ch.lastPartialAt >= this.#partialInterval(model))
      .sort((a, b) => a.ch.partialWall - b.ch.partialWall);
    const asked = new Set<TranscriberLike>();
    for (const { ch, cur, model } of due) {
      if (asked.has(model)) continue;
      asked.add(model);
      this.#guess(ch, cur as CurrentSegment, model); // the filter kept only mics with a sentence
    }
  }

  #guess(ch: Channel, cur: CurrentSegment, model: TranscriberLike) {
    const job = model.tryTranscribe(cur.samples(), { prompt: this.#prompt(model), fallback: false });
    if (!job) return; // model busy; try again on the next audio chunk
    this.#guessing.add(model);
    ch.lastPartialAt = cur.duration;
    ch.partialWall = Date.now();
    job
      .then((result) => {
        if (this.finalized.has(cur.id)) return;
        const text = resultToText(result);
        if (text) this.#partial(ch.mic, cur.id, cur.start, text);
      })
      .catch(() => {}) // a failed live guess is harmless; the final will report errors
      .finally(() => {
        this.#guessing.delete(model);
      });
  }

  /**
   * A live guess of the sentence `id` so far. With Steady live text on, only the words two guesses in a row agree on,
   * and never fewer than already shown; the final line replaces it at the end. The page, the projector and the caption
   * windows all show what is sent here.
   */
  #partial(mic: number, id: number, start: number, text: string) {
    if (this.steadyLive) {
      if (!this.steady.has(id)) this.steady.set(id, new SteadyText());
      const steady = (this.steady.get(id) as SteadyText).update(text);
      if (!steady) return;
      text = steady;
    }
    this.send({ type: 'partial', mic, id, start, text });
  }

  /** The sentence gets no more live guesses: its final line (or none) is next. */
  #endLive(id: number) {
    this.finalized.add(id);
    this.steady.delete(id);
  }

  async #finalize(mic: number, { id, samples, start, end }: Segment, own: boolean, stream: SessionStream | null = null) {
    this.#endLive(id);
    const model = this.transcriberFor(mic);
    this.finalsPending++;
    this.#finals.set(model, (this.#finals.get(model) ?? 0) + 1);
    const seg: Sentence = { id, mic, start, end, own, text: '' };
    this.transcribing.set(id, seg);
    try {
      const whole = () => model.transcribe(samples, { prompt: this.#prompt(model), fallback: true });
      // A streamed sentence whose connection fails at the end is sent once more, whole.
      const result = await (stream ? stream.commit().catch(whole) : whole());
      Object.assign(seg, { text: resultToText(result), model: result.model, ms: Math.round(result.ms) });
      if (process.env.DEBUG) {
        const who = this.mics.length > 1 ? ` mic ${mic + 1}` : '';
        console.log(`[final #${id}${who}] ${result.model} ${(end - start).toFixed(1)} s audio, ${seg.ms} ms: ${seg.text || '(empty)'}`);
      }
    } catch (err: any) {
      this.send({ type: 'error', message: err.message });
    } finally {
      this.finalsPending--;
      const left = (this.#finals.get(model) as number) - 1; // counted above
      if (left) this.#finals.set(model, left);
      else this.#finals.delete(model);
      this.transcribing.delete(id);
      this.#checkBehind();
    }
    this.done.push(seg);
    this.#settle();
  }

  /**
   * Publish transcribed sentences. With several mics, a sentence may first wait until the sentences overlapping it on
   * another mic are transcribed too: when two mics caught the same words, only the mic that heard them more clearly
   * keeps them, because the other one just picked up the other speaker (#waiting says when that can happen).
   */
  #settle() {
    const ready = this.done.filter((seg) => !seg.published && !this.#waiting(seg)).sort((a, b) => a.id - b.id);
    for (const seg of ready) {
      seg.published = true;
      seg.echo = Boolean(seg.text) && this.#heardBetterElsewhere(seg);
      if (seg.echo && process.env.DEBUG) console.log(`[final #${seg.id} mic ${seg.mic + 1}] dropped, another mic heard it more clearly`);
      const text = seg.echo ? '' : seg.text;
      const { id, mic, start, end, model, ms } = seg;
      // model and ms come with the model's answer; a sentence whose request failed has neither, and leaves them out.
      this.send({ type: 'final', mic, id, start, end, text, ...(model !== undefined && ms !== undefined && { model, ms }) });
      if (!text) continue;
      this.transcript = `${this.transcript} ${text}`.trim();
      this.held.push({ id, start, line: `[${fmtTime(start)}] ${this.mics.length > 1 ? `Mic ${mic + 1}: ` : ''}${text}\n` });
    }
    this.#writeHeld();
    const latest = Math.max(...this.done.map((seg) => seg.end));
    this.done = this.done.filter((seg) => !seg.published || seg.end > latest - KEEP_SEC);
  }

  /**
   * Lines go to the .txt in the order they were spoken, by the page's own rule (web/order.ts; #7, #50): a line
   * waits until every sentence that started before it, on any mic, is published (or dropped). A short line on one mic
   * is otherwise finished, and written, before a longer one that started earlier on the other. `all` writes every
   * waiting line (Clear).
   * A sentence that comes to nothing (a cough, or overheard) still counts as being said while its segmenter reports
   * it, so whoever feeds the segmenters asks again afterwards: a line waiting for it was otherwise written only after
   * the next sentence, and after Stop, or with the app closed, not at all.
   */
  #writeHeld(all = false) {
    if (!this.held.length) return;
    const open = all ? [] : [
      ...[...this.transcribing.values()].map((seg) => seg.start),
      ...this.done.filter((seg) => !seg.published).map((seg) => seg.start),
      ...this.mics.map(({ segmenter }) => segmenter.current()?.start ?? Infinity),
    ];
    const earliest = Math.min(...open);
    this.held.sort(spokenOrder);
    const ready = this.held.filter((l) => l.start < earliest);
    if (!ready.length) return;
    this.held = this.held.slice(ready.length);
    this.#saveLine(ready.map((l) => l.line).join(''));
  }

  /**
   * Another mic is still speaking, or still being transcribed, at the same time as this sentence, and its line could
   * still make this one a copy (#heardBetterElsewhere). Only then does the line wait (D5, #6): a line with no word to
   * share, a line of one word that ended while the other mic's speaker talked on, or one whose own mic heard its time
   * more clearly than that mic, is never dropped because of it, so it is published at once (#47). Before, a "Da." said
   * in someone else's sentence waited for the rest of their turn, and a line overlapped at its end by the next speaker
   * waited for the whole of their turn. audio() asks again as the other mic's sentence grows.
   */
  #waiting(seg: Sentence) {
    const { gate } = this;
    const shared = gate ? comparedWords(seg.text).length : 0;
    if (!gate || !shared) return false;
    const speaking = this.mics.filter(({ mic, segmenter }) => {
      const cur = segmenter.current();
      return mic !== seg.mic && cur && seg.end - Math.max(seg.start, cur.start) >= MIN_OVERLAP_SEC;
    });
    const transcribing = [...this.transcribing.values()].filter((t) => t.mic !== seg.mic && overlap(seg, t) >= MIN_OVERLAP_SEC);
    // A line of one word can be a copy only as a piece of the other mic's sentence (#pieceOf): a sentence's last word
    // that reached this mic too (#46). That word ends where its speaker pauses, at the end of their sentence, even when
    // they go on with the next one in the same breath. So the line waits when the other mic's speaker paused right where
    // it ended; a reply ("Bine.") said while they talk on comes at once (#47).
    return [...speaking, ...transcribing].some(({ mic }) => this.#asClear(mic, seg)
      && (shared >= SAME_MIN || gate.pauseAfter(mic, seg.mic, seg.start, seg.end) >= ENDED_SEC));
  }

  /**
   * Mic `other` heard the time of `seg` at least as clearly as seg's own mic: only then can seg be a copy of what
   * `other` caught. The gate keeps each moment's clarity as it was heard, so waiting would not change the answer. A
   * tie (the same mic picked twice) keeps the line of the lower mic. A sentence with a voice of its own mic's in it
   * (seg.own) is no copy, whatever the two lines have in common: with two people at once on a mic between them, that
   * mic's line can hold half of each sentence and be the clearer one. A mic the gate does not have (the mics changed
   * since) cannot be compared: the line is kept.
   */
  #asClear(other: number, seg: Sentence) {
    const gate = this.gate as CrosstalkGate; // the callers check that there is one
    const count = gate.floors.length;
    if (seg.own || other >= count || seg.mic >= count) return false;
    const theirs = gate.louder(other, seg.mic, seg.start, seg.end);
    return theirs > 0 || (theirs === 0 && other < seg.mic);
  }

  /**
   * At least half of this line's words were transcribed on another mic at the same time, and that mic heard this
   * stretch of speech more clearly. Half of this line's own words, not of the shorter line's: a few words of a long
   * sentence that leaked onto the other mic must never cancel the sentence (issue #3), only the other way round. Two
   * words in common at least, or else the line is one word of the other mic's lines, said there at the same moment
   * (#pieceOf). The other mic's overlapping lines count together (one long sentence can be two lines there), lines
   * already dropped do not count (one copy always stays), and clarity is compared over this line's own time, allowing
   * for a mic that is late.
   */
  #heardBetterElsewhere(seg: Sentence) {
    if (!this.gate) return false;
    const mics = new Set(this.done.filter((o) => o.mic !== seg.mic && o.text && !o.echo && overlap(seg, o) > 0).map((o) => o.mic));
    for (const mic of mics) {
      const lines = this.done.filter((o) => o.mic === mic && o.text && !o.echo && overlap(seg, o) > 0).sort((a, b) => a.start - b.start);
      if (lines.reduce((sum, o) => sum + overlap(seg, o), 0) < MIN_OVERLAP_SEC) continue;
      const { count, share } = sharedWords(seg.text, lines.map((o) => o.text).join(' '));
      if (!(count >= SAME_MIN && share >= SAME_WORDS) && !(count === 1 && pieceOf(seg, lines))) continue;
      if (this.#asClear(mic, seg)) return true;
    }
    return false;
  }

  #base() {
    if (!this.stamp) {
      fs.mkdirSync(this.config.transcriptsDir, { recursive: true });
      this.stamp = claimName(this.config.transcriptsDir, fileStamp(new Date()), this.config.maxMics); // creates the .txt
    }
    return path.join(this.config.transcriptsDir, this.stamp);
  }

  /**
   * Adds a line to the .txt. When the disk is full (or the drive is gone) the lines wait here and go first at the next
   * try, so the file catches up once there is room. The page is told once, and again only after a save has worked,
   * after Start (which hides the page's errors) or after Clear (a new file).
   */
  #saveLine(line: string) {
    this.unsaved.push(line);
    this.#saveLines();
  }

  #saveLines() {
    if (!this.unsaved.length) return;
    try {
      if (!this.textFile) {
        this.textFile = `${this.#base()}.txt`;
        this.send({ type: 'file', kind: 'text', name: this.stamp as string, path: shownPath(this.textFile) }); // #base() claimed the name
      }
      appendWhole(this.textFile, this.unsaved.join(''));
      this.unsaved = [];
      this.textErrorSent = false;
    } catch (err: any) {
      if (!this.textErrorSent) this.send({ type: 'error', message: `Could not save transcript: ${err.message}` });
      this.textErrorSent = true;
    }
  }

  #saveAudio(chunks: Float32Array[]) {
    try {
      chunks.forEach((chunk, mic) => this.#audioWriter(mic).append(chunk));
    } catch (err: any) {
      // A full disk or a drive that went away stops the recording, never the transcript. The files keep what was
      // written; ticking Save audio again carries on in them.
      this.saveAudio = false;
      this.send({ type: 'error', message: `Could not save audio: ${err.message}` });
      this.send({ type: 'options', saveAudio: false }); // the page unticks Save audio
    }
  }

  #audioWriter(mic: number) {
    if (!this.audioFiles[mic]) {
      // One file per mic, opened once per transcript, so changing mics never overwrites a recording.
      const file = `${this.#base()}${this.mics.length > 1 ? `-mic${mic + 1}` : ''}.wav`;
      this.audioFiles[mic] = { file, writer: new WavWriter(file, { resume: this.resumed }) };
      this.send({ type: 'file', kind: 'audio', mic, name: this.stamp as string, path: shownPath(file) }); // #base() claimed the name
    }
    return (this.audioFiles[mic] as AudioFile).writer;
  }

  #closeFiles() {
    for (const audio of this.audioFiles) audio?.writer.close();
    this.audioFiles = [];
    this.#writeHeld(true); // lines still waiting for an earlier sentence belong to this transcript
    this.#saveLines(); // a last try: lines still without room belong to no file after Clear, as on the page
    this.unsaved = [];
    this.textErrorSent = false;
    this.textFile = null;
    this.stamp = null;
    this.resumed = false;
  }
}
