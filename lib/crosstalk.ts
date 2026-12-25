import { FRAME } from './vad.ts';
import { BANDS, REACH, SMEARED, bandPowers, standsOut } from './voices.ts';
import { SAMPLE_RATE } from './wav.ts';
import type { Frame, NoiseFloor as Floor } from '../types/audio.ts';

const FRAME_SEC = FRAME / SAMPLE_RATE; // 32 ms
const HOLD = 8; // frames either side (~0.25 s): a Bluetooth mic delivers its audio up to this much later than a wired one
const OWN = 3; // frames either side (~0.1 s) for a mic's own level: one syllable, not the previous speaker's last words
const MIN_FLOOR = 0.0005; // -66 dBFS; mics with built-in noise cancelling can go almost silent between words
const NO_SIGNAL = 1e-5; // -100 dBFS: digital silence from a mic that is not connected (yet), not its room noise
const MIN_CLARITY = 10; // dB above a mic's noise; the detector stays on briefly after speech ends
const HISTORY = Math.round(120 / FRAME_SEC); // clarity is kept for 2 minutes, for deficit() and louder()
const QUIET_FRAMES = 50; // ~1.6 s of moments in which no mic heard speech: each mic's noise level is taken from these
const ENOUGH_QUIET = 25; // of them (~0.8 s): a level learned from fewer may be speech the detector noticed late (NoiseFloor.level)
const GLUED = 8; // frames (~0.25 s, a word): the least of another person's speech ownPart() cuts off
const REPLY = 4; // frames in which a mic's own person stands out that make a reply (ownPart): a "Da." of 0.35 s has about 6
const SETTLE = 16; // frames (~0.5 s) after the mics changed in mid-meeting in which no noise level is learned (#learn)
const FEW = 12; // frames of speech (~0.4 s): fewer say nothing about whose voice they are (ownVoice)
const STANDS_OUT = 0.9; // how far a mic's speech must stand out to be its own person's, as a share of how much its level swings,
const AND_IN_SHORT = 6; // plus this divided by the frames of speech: a word or two can stand out by chance (ownVoice)
const OUTSTANDING = 0.9; // ownVoice() asks how far a sentence's most outstanding frames stand out: the one 90 % are below,
// and in a short one the one under a click's (SMEARED), which nobody's voice is as short as
const THEIRS_DB = 3; // a moment that stands out no more than this from what the other mics heard may be another person's (ownPart)
const OURS_DB = 4; // and one that stands out more than this is this mic's own person's
const OURS_WEIGHT = 4; // one moment of the mic's own person outweighs this many of another's: two people at once share most moments
const LOWS = 3; // a mic's quietest frames kept (NoiseFloor.lowest is the loudest of them): one odd frame is no evidence

const db = (level: number) => 20 * Math.log10(Math.max(level, 1e-9));
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)];
const mean = (xs: number[]) => xs.reduce((sum, x) => sum + x, 0) / xs.length;
const frames0 = (count: number) => Array.from({ length: count }, () => ({ speech: 0, kept: 0 }));

/** A moment waiting for look-ahead: one frame per mic, the detector's verdicts and each mic's clarity. */
type Entry = { frames: Frame[]; speech: boolean[]; clarity: number[] };

/**
 * A mic's background noise in dB: the 20th percentile of its levels (where the quietest fifth ends) over the last
 * QUIET_FRAMES frames in which no mic heard speech (CrosstalkGate.#learn). Not an average: the detector can take most
 * of a second to notice someone starting softly ("Era…"), and those frames, learned as noise, made a mic look 10–20 dB
 * noisier until the next long pause, so the other mic's bleed won (issue #3). Being louder than the room, they rarely
 * reach the quietest fifth, and neither do a door or a chair. Until its first quiet frame a mic counts as noisy as the
 * others, and no noisier than its own quietest frame (CrosstalkGate.floorDb).
 */
class NoiseFloor {
  db = db(MIN_FLOOR);
  learned = false;
  lows: number[] = []; // dB: the LOWS quietest whole frames the mic has sent, speech or not, quietest first
  silent = true; // the frame before had no signal, or there was none yet
  levels: number[] = []; // dB, oldest first
  frames: number[] = []; // the frame index of each level

  /** The mic's noise is no louder than this: the loudest of its LOWS quietest frames (Infinity until it has that many). */
  get lowest() {
    return this.lows.length === LOWS ? this.lows[LOWS - 1] : Infinity;
  }

  /**
   * The noise level to count with. Learned from less than ENOUGH_QUIET frames it may be speech: when a recording starts
   * in the middle of a sentence, the detector often needs longer than HOLD frames to notice it, and what is said until
   * then is learned as noise (-15 dBFS, say). Nothing that person said was then clear enough to be kept, in the next
   * recording either. The mic's quietest frames bring such a level down. Later they do not count: a room can get noisier.
   */
  get level() {
    return this.levels.length < ENOUGH_QUIET ? Math.min(this.db, this.lowest) : this.db;
  }

  /**
   * Any frame of the mic, whatever is being said. Not a frame without signal (not connected, or muted in the page),
   * and not the first one after it: the frame in which a mic is unmuted, plugged back in or added is part silence,
   * and would count as a noise far below the real one.
   */
  hear(level: number) {
    const signal = level >= NO_SIGNAL;
    const whole = signal && !this.silent;
    this.silent = !signal;
    if (!whole) return;
    const value = db(Math.max(level, MIN_FLOOR));
    if (this.lows.length === LOWS && value >= this.lows[LOWS - 1]) return;
    this.lows.push(value);
    this.lows.sort((a, b) => a - b);
    if (this.lows.length > LOWS) this.lows.pop();
  }

  push(level: number, index: number) {
    if (level < NO_SIGNAL) return;
    this.levels.push(db(Math.max(level, MIN_FLOOR)));
    this.frames.push(index);
    if (this.levels.length > QUIET_FRAMES) {
      this.levels.shift();
      this.frames.shift();
    }
    this.#update();
  }

  /** Speech noticed at frame `index`: the frames just before it were probably its start, not the room. */
  forget(index: number) {
    // No frames: at(-1) is undefined, which compares false, as wanted.
    if (!((this.frames.at(-1) as number) >= index)) return;
    while ((this.frames.at(-1) as number) >= index) {
      this.levels.pop();
      this.frames.pop();
    }
    this.#update();
  }

  #update() {
    this.learned = this.levels.length > 0;
    this.db = this.learned ? [...this.levels].sort((a, b) => a - b)[Math.floor((this.levels.length - 1) / 5)] : db(MIN_FLOOR);
  }
}

/** A mic's noise level before anything is known about it (the session keeps one per device, Session.setDevices). */
export const noiseFloor = (): Floor => new NoiseFloor();

/**
 * Mics in one room all hear every speaker, the farther ones more quietly ("bleed"). Each mic should only
 * transcribe its own speaker, so a mic's frame keeps its speech only while that mic hears it nearly as clearly
 * as the clearest other mic does around the same moment (within marginDb).
 *
 * Clarity is a mic's level above its own background noise, which cancels out the different volumes of, say,
 * a Bluetooth headset and a wired mic. Decisions come HOLD frames late, so a mic that delivers its audio later
 * is still compared with the same moment on the others.
 */
export class CrosstalkGate {
  marginDb: number;
  floors: Floor[];
  history: Float32Array[];
  power: Float32Array[][];
  heard: Uint8Array[];
  kept: Uint8Array[];
  latest: number;
  past: Entry[];
  ahead: Entry[];
  counts: { speech: number; kept: number }[];
  settling: number;

  /** floors: each mic's noise as learned before the mics changed (the same devices, most likely), kept if given. */
  constructor(count: number, marginDb: number, floors: Floor[] = []) {
    this.marginDb = marginDb;
    this.floors = Array.from({ length: count }, (_, mic) => floors[mic] ?? new NoiseFloor());
    this.history = Array.from({ length: count }, () => new Float32Array(HISTORY).fill(NaN)); // clarity
    this.power = Array.from({ length: BANDS }, () => Array.from({ length: count }, () => new Float32Array(HISTORY))); // by band, for ownVoice()
    this.heard = Array.from({ length: count }, () => new Uint8Array(HISTORY)); // the detector's verdict, before the gate
    this.kept = Array.from({ length: count }, () => new Uint8Array(HISTORY)); // and the gate's: the mic's own speech
    this.latest = -1; // index of the newest frame in history
    this.past = []; // decided entries, kept as look-back
    this.ahead = []; // entries waiting for look-ahead
    this.counts = frames0(count); // speech frames per mic, and how many were kept, for report()
    this.settling = floors.some((floor) => floor?.learned) ? SETTLE : 0; // the mics changed while the meeting goes on
  }

  setMargin(marginDb: number) {
    this.marginDb = marginDb;
  }

  /** One frame per mic, all from the same moment (Segmenter.analyze). Returns the frames from HOLD frames ago, decided, or null. */
  push(frames: Frame[]): Frame[] | null {
    const speech = frames.map((f) => f.loud);
    const settling = this.settling > 0; // a device may still be starting: its frames are no evidence of its noise
    const clarity = frames.map((f, mic) => {
      if (!settling) this.floors[mic].hear(f.level);
      const value = db(f.level) - this.floorDb(mic);
      this.history[mic][f.index % HISTORY] = value;
      bandPowers(f.samples).forEach((power, band) => (this.power[band][mic][f.index % HISTORY] = power));
      this.heard[mic][f.index % HISTORY] = f.loud ? 1 : 0;
      return value;
    });
    this.latest = frames[0].index;
    this.#learn(frames, speech);
    this.ahead.push({ frames, speech, clarity });
    return this.ahead.length > HOLD ? this.#decide() : null;
  }

  /**
   * A mic's noise level for its clarity: as learned, or, until its first quiet frame, the level of the mics that have
   * one (their median). A mic chosen in the middle of a lively meeting, or one that connects late, may hear nobody
   * pause for a long time; counted as almost silent (MIN_FLOOR) beside mics measured at their real, higher noise, it
   * looked some 10 dB clearer than it was, and what it overheard of the others passed as its own speech.
   * But never above the quietest frames the mic itself has sent (NoiseFloor.lowest): a quiet mic (low gain, noise
   * cancelling) beside noisier ones would count as noisy as they are, its own person would be less than MIN_CLARITY
   * above that, and nothing they said would be kept until the whole room paused. Between two words a mic falls close
   * to its real noise, so the first few of those moments correct the guess. With no mic measured yet they all count
   * the same.
   */
  floorDb(mic: number) {
    const floor = this.floors[mic];
    const known = this.floors.filter((f) => f.learned).map((f) => f.level);
    return floor.learned || !known.length ? floor.level : Math.min(median(known), floor.lowest);
  }

  /**
   * Decide the frames still waiting for look-ahead (Stop pressed). The newest frames may be the start of speech that
   * nobody will notice any more, so they are no noise (as in #learn): Start pressed while people talk and Stop 0.1 s
   * later left their speech as the mics' noise, and the next recording took all they said for noise until a pause.
   */
  drain(): Frame[][] {
    const out: Frame[][] = [];
    while (this.ahead.length) out.push(this.#decide());
    for (const floor of this.floors) floor.forget(this.latest - HOLD);
    return out;
  }

  /** One line for the server log: each mic's noise and how much of the speech it heard was kept as its own. */
  report() {
    const line = this.floors.map((floor, mic) => {
      const { speech, kept } = this.counts[mic];
      return `mic ${mic + 1}: noise ${floor.learned ? `${floor.level.toFixed(0)} dB` : 'not measured yet'}, kept ${kept} of ${speech} speech frames`;
    });
    this.counts = frames0(this.floors.length);
    return line.join(' · ');
  }

  /**
   * How much less clearly a mic heard its speech between two session times (seconds) than the clearest other mic
   * heard the same moments, in dB: at every frame where this mic's detector heard speech, each mic's clearest moment
   * within HOLD frames (allowing for lag), and the median of the differences. Positive: another mic heard it better;
   * NaN if this mic heard no speech there. Over a whole sentence, the other person's words that got through for a
   * moment come out well above zero (5–10 dB in the tests), the mic's own speech below zero even where it overlaps the
   * other person, and the same audio on two mics exactly 0.
   * With three mics or more, two people talking at once reach a mic that is neither's as the sum of both: on table
   * mics (each person 6 dB down on the others' mics) that is only some 3 dB under each of their own mics, less than
   * a sentence must be behind to be someone else's, and the mic's line was a jumble of both sentences that no line
   * elsewhere had word for word (found by SCN-11). So where more than one other mic heard a moment more clearly than
   * this one, this mic is compared with them together, by the sum of their power: two equally clear ones count 3 dB
   * clearer than each. One clearer mic, the usual case and the only one with two mics, counts as before, and so does
   * a mic that is itself the clearest or second clearest (a person talking over another).
   */
  deficit(mic: number, start: number, end: number) {
    const gaps = this.#gaps(mic, start, end, true).map(({ gap }) => gap);
    return gaps.length ? median(gaps) : NaN;
  }

  /**
   * How far the speech this mic heard between two session times stands out from what the other mics heard (voices.ts):
   * its most outstanding frames, in each band against how much the mic's level swings there, averaged over the bands,
   * and divided by what it takes. Above 1 somebody was talking into this mic whom the others hardly heard, however
   * loud another person was at the same time; what a mic only overhears stays below that, and so does a person whom
   * two mics hear equally well. NaN when there is too little speech to say. deficit() cannot tell the two apart: with
   * two people talking at once, the louder one's mic hears nearly every moment more clearly than the softer one's,
   * whose whole sentence then counted as overheard (ROOM-22).
   */
  ownVoice(mic: number, start: number, end: number) {
    const { frames, swing } = this.#standsOut(mic, start, end);
    if (!frames.length) return NaN;
    const outstanding = Math.min(Math.floor(OUTSTANDING * (frames.length - 1)), frames.length - 1 - SMEARED); // FEW is well over SMEARED
    const most = (band: number) => frames.map(({ over }) => over[band]).sort((a, b) => a - b)[outstanding];
    return mean(swing.map((deviation, band) => most(band) / Math.max(1, deviation))) / (STANDS_OUT + AND_IN_SHORT / frames.length);
  }

  /**
   * standsOut() at every frame between two session times in which this mic's detector heard speech, but where a mic's
   * sound was lost; no frames if there are too few.
   */
  #standsOut(mic: number, start: number, end: number) {
    const from = Math.max(Math.floor(start / FRAME_SEC), this.latest - HISTORY + 1 + REACH, REACH);
    const to = Math.min(Math.ceil(end / FRAME_SEC), this.latest + 1 - REACH);
    const heard: number[] = [];
    for (let i = from; i < to; i++) if (this.heard[mic][i % HISTORY]) heard.push(i);
    if (heard.length < FEW) return { frames: [], swing: [] };
    const first = from - REACH;
    const power = this.power.map((mics) => mics.map((ring) => Float64Array.from({ length: to + REACH - first }, (_, i) => ring[(first + i) % HISTORY])));
    const { at, over, swing } = standsOut(power, mic, heard.map((i) => i - first));
    if (at.length < FEW) return { frames: [], swing: [] };
    return { frames: over.map((over, k) => ({ index: first + at[k], over })), swing };
  }

  /**
   * The part of this mic's sentence that is its own person's, in session seconds, when another person's speech is
   * joined to it: the same times when there is none to cut. At the end (issue #46): someone stops, the person on
   * another mic goes on talking, some of that person's sounds reach this mic nearly as clearly as their own, the gate
   * lets them through, and the sentence goes on with them for as long as the pauses are short. At the start: this
   * mic catches the end of what another person says, and its own person answers it.
   * What is cut off there another mic heard more clearly, and what this mic heard of it does not stand out from that
   * (THEIRS_DB), but for a few moments, by GLUED frames at least; and this mic heard it more than limitDb more quietly
   * than its own person's speech in the rest (OURS_DB), of which there are at least REPLY frames. Someone who talks
   * softly while another person talks louder stands out, or keeps their level, and so keeps their words.
   */
  ownPart(mic: number, start: number, end: number, limitDb: number): { start: number; end: number } {
    const gaps = new Map(this.#gaps(mic, start, end).map((gap) => [gap.index, gap]));
    const frames = this.#standsOut(mic, start, end).frames.flatMap(({ index, over }) => {
      const gap = gaps.get(index);
      return gap ? [{ ...gap, over: mean(over) }] : [];
    });
    /** How many of `list`, from its first frame on, are another person's; `list` is in time order, or from the end. */
    const theirs = (list: typeof frames) => {
      let score = 0;
      let best = 0;
      let count = 0;
      list.forEach((frame, k) => {
        score += frame.over <= THEIRS_DB && frame.gap > 0 ? 1 : -OURS_WEIGHT;
        if (score > best) [best, count] = [score, k + 1];
      });
      const ours = list.slice(count).filter(({ over }) => over > OURS_DB);
      if (best < GLUED || ours.length < REPLY) return 0;
      const level = (part: typeof frames) => median(part.map(({ own }) => own));
      return level(ours) - level(list.slice(0, count)) > limitDb ? count : 0;
    };
    const after = theirs([...frames].reverse());
    const rest = frames.slice(0, frames.length - after);
    const before = theirs(rest);
    return { start: before ? rest[before].index * FRAME_SEC : start, end: after ? frames[rest.length].index * FRAME_SEC : end };
  }

  /**
   * How long the speaker on mic `other` paused when this mic's speech between two session times ended, in seconds
   * (issue #46): the longest stretch without speech of `other`'s own (as the gate kept it) that begins within HOLD
   * frames of this mic's last speech there, allowing for lag. A sentence's last word that reached this mic too ends
   * where its speaker pauses; a reply said while they talk on does not. A stretch that reaches the frames not decided
   * yet is Infinity (the pause may go on); 0 if this mic kept no speech there.
   */
  pauseAfter(other: number, mic: number, start: number, end: number): number {
    const decided = this.latest - HOLD;
    const from = Math.max(Math.floor(start / FRAME_SEC), decided - HISTORY + 1 + 2 * HOLD);
    let last = -1;
    for (let i = Math.min(Math.ceil(end / FRAME_SEC), decided); i >= from && last < 0; i--) if (this.kept[mic][i % HISTORY]) last = i;
    if (last < 0) return 0;
    let longest = 0;
    for (let k = last - HOLD; k <= last + HOLD; k++) {
      let run = 0;
      while (k + run <= decided && !this.kept[other][(k + run) % HISTORY]) run++;
      if (k + run > decided) return Infinity;
      longest = Math.max(longest, run);
    }
    return longest * FRAME_SEC;
  }

  /**
   * At every frame between two session times where this mic's detector heard speech: how much more clearly the
   * clearest other mic heard that moment (dB), each mic at its clearest within HOLD frames, allowing for lag.
   * together: when more than one other mic heard the moment more clearly than this one, they count together, by the
   * sum of their power (deficit()).
   */
  #gaps(mic: number, start: number, end: number, together = false) {
    const from = Math.max(Math.floor(start / FRAME_SEC), this.latest - HISTORY + 1 + HOLD);
    const to = Math.min(Math.ceil(end / FRAME_SEC), this.latest + 1 - HOLD);
    const peak = (m: number, i: number) => {
      let best = -Infinity;
      for (let k = i - HOLD; k <= i + HOLD; k++) best = Math.max(best, this.history[m][k % HISTORY]);
      return best;
    };
    const gaps: { index: number; own: number; gap: number }[] = [];
    for (let i = from; i < to; i++) {
      if (!this.heard[mic][i % HISTORY]) continue;
      const own = peak(mic, i);
      const others = this.history.map((_, other) => (other === mic ? -Infinity : peak(other, i)));
      let rival = Math.max(...others);
      if (!Number.isFinite(own) || !Number.isFinite(rival)) continue;
      // Two people at once: the mics that heard the moment more clearly than this one count together (their power).
      const clearer = together ? others.filter((p) => p > own) : [];
      if (clearer.length > 1) rival = 10 * Math.log10(clearer.reduce((sum, p) => sum + 10 ** (p / 10), 0));
      gaps.push({ index: i, own, gap: rival - own });
    }
    return gaps;
  }

  /**
   * How much more clearly mic `a` heard the time between two session times than mic `b` (dB, may be negative): the
   * average power of each mic's clarity over that time, widened by the lag a mic may have. The same audio on both
   * mics gives exactly 0.
   */
  louder(a: number, b: number, start: number, end: number) {
    const from = Math.max(Math.floor(start / FRAME_SEC) - HOLD, this.latest - HISTORY + 1);
    const to = Math.min(Math.ceil(end / FRAME_SEC) + HOLD, this.latest + 1);
    const power = (mic: number) => {
      let sum = 0;
      for (let i = from; i < to; i++) sum += 10 ** ((this.history[mic][i % HISTORY] || 0) / 10);
      return 10 * Math.log10(sum / Math.max(1, to - from));
    };
    return power(a) - power(b);
  }

  /**
   * Each mic's background noise, from frames in which no mic hears speech, now or in the next HOLD frames: the detector
   * often notices speech a little after it starts (and after speech it stays on a little longer by itself).
   * Not from the first SETTLE frames after the mics changed in mid-meeting: every detector starts again then, in the
   * middle of whatever is being said, and takes longer than HOLD frames to notice it. One such frame, of speech, was
   * all a newly chosen mic had as its noise level (-22 dBFS, say): it then heard its own person as barely above its
   * noise, their words went to the other mics, and that lasted until the next pause. The mics that were there keep
   * their levels meanwhile, and a new one counts as noisy as they are (floorDb).
   */
  #learn(frames: Frame[], speech: boolean[]) {
    const settling = this.settling > 0;
    if (settling) this.settling--;
    if (speech.some(Boolean)) this.floors.forEach((floor) => floor.forget(this.latest - HOLD));
    else if (!settling) frames.forEach((f, mic) => this.floors[mic].push(f.level, f.index));
  }

  #decide() {
    const entry = this.ahead.shift() as Entry; // only called while something waits
    const window = [...this.past, entry, ...this.ahead];
    // Each mic's clearest moment in the whole window (allowing for lag), against this mic's own current syllable.
    const peak = (w: Entry[], mic: number) => Math.max(...w.map((x) => x.clarity[mic]));
    const at = this.past.length;
    const near = window.slice(Math.max(0, at - OWN), at + OWN + 1);
    entry.frames.forEach((frame, mic) => {
      const rival = Math.max(...entry.frames.map((_, other) => (other === mic ? -Infinity : peak(window, other))));
      if (entry.clarity[mic] < MIN_CLARITY || peak(near, mic) < rival - this.marginDb) frame.loud = false;
      this.counts[mic].speech += Number(entry.speech[mic]);
      this.counts[mic].kept += Number(frame.loud);
      this.kept[mic][frame.index % HISTORY] = frame.loud ? 1 : 0;
    });
    this.past.push(entry);
    if (this.past.length > HOLD) this.past.shift();
    return entry.frames;
  }
}
