import { FRAME } from './vad.ts';
import { SAMPLE_RATE } from './wav.ts';

/**
 * Whether a mic's speech is a voice of its own or only what the other mics hear too. Every mic in a room hears every
 * speaker, so loudness cannot tell: two people at once, and the louder one can be louder on both mics. But what a mic
 * overhears rises and falls with the other mics' levels, in every band of the spectrum, while its own person's
 * syllables do not. So its power is explained by the other mics' as well as they can (each at one level and one lag,
 * with the room's echo after it), and what is left over is somebody the others hardly hear.
 */

/** Hz: the low, middle and high sounds of speech. Two people at once rarely fill all three at the same moment. */
const BANDS_HZ = [[100, 700], [700, 2000], [2000, 7000]];
export const BANDS = BANDS_HZ.length;

const SMOOTH = 1; // frames either side a level is averaged over: two mics never cut a syllable at the same place
export const SMEARED = 2 * SMOOTH + 1; // frames a single loud one (a click) shows in after that
const LAG = 12; // frames (~0.38 s): the most one mic may be later than another (measured: up to 0.27 s, on Windows with noise suppression on)
export const REACH = SMOOTH + LAG; // frames needed before the first and after the last one looked at
const ECHO = 0.25; // how much of a sound's echo is left a frame later (-6 dB in 32 ms: gone in 0.3 s, as in a furnished room)
const TURNS = 60; // of the fit below; more change nothing
const SILENCE = 1e-12; // -120 dBFS, under any mic's noise: keeps the logarithms finite

const dB = (power: number) => 10 * Math.log10(power);
const quarter = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor((xs.length - 1) / 4)]; // the value a quarter of them are below
const deviation = (xs: number[]) => {
  const mean = xs.reduce((sum, x) => sum + x, 0) / xs.length;
  return Math.sqrt(xs.reduce((sum, x) => sum + (x - mean) ** 2, 0) / xs.length);
};

// A radix-2 FFT of one frame, with its tables.
const BINS = BANDS_HZ.map((edges) => edges.map((hz) => Math.round((hz / SAMPLE_RATE) * FRAME)));
const WINDOW = Float64Array.from({ length: FRAME }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FRAME));
const WINDOW_POWER = 0.375; // what the window leaves of a frame's power
const COS = Float64Array.from({ length: FRAME / 2 }, (_, i) => Math.cos((2 * Math.PI * i) / FRAME));
const SIN = Float64Array.from({ length: FRAME / 2 }, (_, i) => Math.sin((2 * Math.PI * i) / FRAME));
const BITS = Math.log2(FRAME);
const REVERSED = Uint16Array.from({ length: FRAME }, (_, i) => {
  let reversed = 0;
  for (let bit = 0; bit < BITS; bit++) reversed |= ((i >> bit) & 1) << (BITS - 1 - bit);
  return reversed;
});
const re = new Float64Array(FRAME);
const im = new Float64Array(FRAME);

/** The power of one detector frame in each band (a full-scale sine wave: 0.5 in its band). */
export function bandPowers(samples: Float32Array): number[] {
  if (samples.length !== FRAME) return BINS.map(() => 0);
  for (let i = 0; i < FRAME; i++) re[REVERSED[i]] = samples[i] * WINDOW[i];
  im.fill(0);
  for (let half = 1; half < FRAME; half *= 2) {
    const step = FRAME / 2 / half;
    for (let start = 0; start < FRAME; start += 2 * half) {
      for (let k = 0; k < half; k++) {
        const a = start + k;
        const b = a + half;
        const x = re[b] * COS[k * step] + im[b] * SIN[k * step];
        const y = im[b] * COS[k * step] - re[b] * SIN[k * step];
        re[b] = re[a] - x;
        im[b] = im[a] - y;
        re[a] += x;
        im[a] += y;
      }
    }
  }
  return BINS.map(([from, to]) => {
    let sum = 0;
    for (let bin = from; bin < to; bin++) sum += re[bin] ** 2 + im[bin] ** 2;
    return (2 * sum) / (FRAME * FRAME * WINDOW_POWER); // twice: the spectrum's other half
  });
}

/** Each frame's power, averaged with SMOOTH frames either side. */
function smooth(power: Float64Array) {
  return power.map((_, i) => {
    let sum = 0;
    for (let k = i - SMOOTH; k <= i + SMOOTH; k++) sum += power[k] || 0;
    return sum / (2 * SMOOTH + 1) + SILENCE;
  });
}

/**
 * What each frame still holds of the echo of the frames before it. A person's own mic falls silent when they do, but a
 * mic across the room hears them die away: without this, the end of every syllable stood out by 20 dB on the far mic.
 */
function echo(power: Float64Array) {
  let left = 0;
  return power.map((_, i) => (left = ECHO * (left + (power[i - 1] ?? 0))));
}

/** How alike two mics' levels rise and fall over the frames `at`, the second mic's `lag` frames later: 1 the same, 0 not at all. */
function correlation(a: Float64Array, b: Float64Array, at: number[], lag: number) {
  let [sa, sb, saa, sbb, sab] = [0, 0, 0, 0, 0];
  for (const i of at) {
    const x = a[i];
    const y = b[i + lag];
    sa += x;
    sb += y;
    saa += x * x;
    sbb += y * y;
    sab += x * y;
  }
  const n = at.length;
  const spread = Math.sqrt(Math.max(0, saa - (sa * sa) / n) * Math.max(0, sbb - (sb * sb) / n));
  return spread > 0 ? (sab - (sa * sb) / n) / spread : 0;
}

/**
 * What is left of `target` at each frame after the mix of `sources` closest to it (least squares) is taken away. No
 * source has a gain below zero, a mic can only add what it hears; the gains are found one at a time, in turns.
 */
function unexplained(target: Float64Array, sources: Float64Array[]) {
  const rest = target.slice();
  const sizes = sources.map((source) => source.reduce((sum, x) => sum + x * x, Number.MIN_VALUE));
  const gains = sources.map(() => 0);
  for (let turn = 0; turn < TURNS; turn++) {
    sources.forEach((source, s) => {
      let step = 0;
      for (let k = 0; k < rest.length; k++) step += source[k] * rest[k];
      step = Math.max(-gains[s], step / sizes[s]);
      gains[s] += step;
      for (let k = 0; k < rest.length; k++) rest[k] -= source[k] * step;
    });
  }
  return rest;
}

/**
 * For each mic, the frames that say nothing because its sound was lost there: a computer that cannot keep up for a
 * moment gets no sound from one mic and puts digital silence in its place, while the other mics go on. With the frames
 * whose average reaches into it, and those that lack its echo. A mic silent for most of the frames `at` lost nothing: it
 * is muted, not connected, or sends nothing while its person says nothing.
 */
function soundLost(power: Float64Array[][], at: number[]): boolean[][] {
  return power[0].map((frames, mic) => {
    const silent = Array.from(frames, (_, i) => power.every((mics) => mics[mic][i] === 0));
    const often = at.filter((i) => silent[i]).length > at.length / 2;
    return silent.map((_, i) => !often && silent.slice(Math.max(0, i - SMEARED), i + SMOOTH + 1).includes(true));
  });
}

/**
 * The frames that could be judged (not those where a mic's sound was lost); per frame and band, how far the mic stands
 * out (dB); and per band, how much its own level swings (dB).
 */
export interface StandsOut {
  at: number[];
  over: number[][];
  swing: number[];
}

/**
 * How far mic `mic` stands out, at each of the frames `at` and in each band, from the best mix of what the other mics
 * heard and its own steady noise: in dB, about 0 where the others explain it. `power` is [band][mic][frame], with
 * REACH frames before the first and after the last of `at`. The swing is the standard deviation of the mic's level over
 * those frames: the more it goes up and down, by a clean voice in a quiet room or by a filter that takes away part of
 * what a mic overhears, now more, now less, the more is left unexplained of what it only overhears.
 */
export function standsOut(power: Float64Array[][], mic: number, frames: number[]): StandsOut {
  const smoothed = power.map((mics) => mics.map(smooth));
  const levels = smoothed.map((mics) => mics.map((frames) => frames.map(dB)));
  const lost = soundLost(power, frames);
  const both = (other: number, lag: number) => frames.filter((i) => !lost[mic][i] && !lost[other][i + lag]);
  // One lag per mic, the same in every band: where the two mics' levels are most alike.
  const lags = power[0].map((_, other) => {
    let best = { lag: 0, alike: -Infinity };
    if (other === mic) return 0;
    for (let lag = -LAG; lag <= LAG; lag++) {
      const heard = both(other, lag);
      const alike = levels.reduce((sum, mics) => sum + correlation(mics[mic], mics[other], heard, lag), 0);
      if (alike > best.alike) best = { lag, alike };
    }
    return best.lag;
  });
  const at = frames.filter((i) => lags.every((lag, other) => !lost[other][i + lag]));
  // A mic without signal (muted, or not connected) explains nothing, and beside it no moment would count as a quiet one.
  const live = power[0].map((_, other) => other).filter((other) => other !== mic && power.some((mics) => at.some((i) => mics[other][i + lags[other]] > SILENCE)));
  const bands = smoothed.map((mics) => {
    const own = Float64Array.from(at, (i) => mics[mic][i]);
    const quietest = own.reduce((least, p) => Math.min(least, p), Infinity); // its noise is no louder than that
    const during = (frames: Float64Array, other: number) => Float64Array.from(at, (i) => frames[i + lags[other]]);
    const others = live.map((other) => during(mics[other], other));
    const echoes = live.map((other) => during(echo(mics[other]), other));
    // Every frame counts alike, however loud: as a share of its own power, or of half of what the mic hears of the
    // others at the least if that is more. Without that, a moment in which it is muted or cut off decided the whole fit.
    const usual = others.map((heard) => quarter(Array.from(heard, (p, k) => own[k] / (p + SILENCE))));
    const scale = own.map((p, k) => (others.length ? Math.max(p, 0.5 * Math.min(...others.map((heard, o) => usual[o] * heard[k]))) : p));
    const share = (power: Float64Array) => power.map((p, k) => p / scale[k]);
    const target = share(own);
    const rest = unexplained(target, [own.map(() => quietest), ...others, ...echoes].map(share));
    return target.map((p, k) => dB(p / Math.max(SILENCE, p - rest[k])));
  });
  return { at, over: at.map((_, k) => bands.map((band) => band[k])), swing: levels.map((mics) => deviation(at.map((i) => mics[mic][i]))) };
}
