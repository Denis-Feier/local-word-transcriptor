// Synthetic conditions for the benchmark suite: noise at a given signal-to-noise ratio, a quiet speaker, a mic across
// the room, silence. Seeded, so every computer makes the same audio from the same clip.
import { SAMPLE_RATE } from '../wav.ts';

/** Uniform white noise in -1..1 from a small seeded generator (Park–Miller). */
export function noiseSource(seed = 7): () => number {
  let s = (seed % 2147483647) || 1;
  return () => ((s = (s * 16807) % 2147483647) / 2147483647) * 2 - 1;
}

export function rms(samples: Float32Array) {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return samples.length ? Math.sqrt(sum / samples.length) : 0;
}

export const db = (ratio: number) => 20 * Math.log10(ratio);

/** The clip with white noise added, snrDb quieter than the speech (measured as RMS over the whole clip). */
export function withNoise(samples: Float32Array, snrDb: number, seed = 7) {
  const speech = rms(samples) || 1e-4;
  const amp = (speech / 10 ** (snrDb / 20)) * Math.sqrt(3); // uniform noise with this RMS
  const rnd = noiseSource(seed);
  const out = new Float32Array(samples.length);
  for (let i = 0; i < out.length; i++) out[i] = Math.max(-1, Math.min(1, samples[i] + rnd() * amp));
  return out;
}

/** The clip gainDb louder (negative: quieter), clipped to -1..1. */
export function withGain(samples: Float32Array, gainDb: number) {
  const g = 10 ** (gainDb / 20);
  const out = new Float32Array(samples.length);
  for (let i = 0; i < out.length; i++) out[i] = Math.max(-1, Math.min(1, samples[i] * g));
  return out;
}

/** What a mic across the room hears: a few early reflections and duller sound (one-pole low-pass), at the same level. */
export function inRoom(samples: Float32Array) {
  const taps: [number, number][] = [[0, 1], [0.011, 0.5], [0.023, 0.35], [0.041, 0.25], [0.067, 0.15]].map(([t, g]) => [Math.round(t * SAMPLE_RATE), g]);
  const out = new Float32Array(samples.length + (taps.at(-1) as [number, number])[0]);
  for (const [delay, gain] of taps) for (let i = 0; i < samples.length; i++) out[i + delay] += gain * samples[i];
  let y = 0;
  for (let i = 0; i < out.length; i++) out[i] = y = y + 0.35 * (out[i] - y);
  const level = rms(samples) / (rms(out) || 1e-9);
  for (let i = 0; i < out.length; i++) out[i] = Math.max(-1, Math.min(1, out[i] * level));
  return out;
}

export const silence = (seconds: number) => new Float32Array(Math.round(seconds * SAMPLE_RATE));

/** White noise alone, at levelDbfs (RMS), e.g. an empty room (-50) or a fan next to the mic (-30). */
export function noiseOnly(seconds: number, levelDbfs: number, seed = 11) {
  const amp = 10 ** (levelDbfs / 20) * Math.sqrt(3);
  const rnd = noiseSource(seed);
  const out = silence(seconds);
  for (let i = 0; i < out.length; i++) out[i] = rnd() * amp;
  return out;
}

/** Clips one after the other with a short pause between them, as one long sentence. */
export function joinClips(clips: Float32Array[], pauseSec = 0.3) {
  const pause = silence(pauseSec);
  const length = clips.reduce((n, c) => n + c.length, 0) + pause.length * (clips.length - 1);
  const out = new Float32Array(Math.max(0, length));
  let offset = 0;
  clips.forEach((c, i) => {
    if (i) offset += pause.length;
    out.set(c, offset);
    offset += c.length;
  });
  return out;
}

/**
 * The clip with another person talking under it (#75): `voices` joined one after the other (with joinClips' pause),
 * repeated until they last as long as the clip and cut there, snrDb quieter than the speech (RMS over the whole of
 * each). What a mic hears of the person beside it, the noise a meeting room mostly has.
 */
export function withVoice(samples: Float32Array, voices: Float32Array[], snrDb: number) {
  const voice = joinClips(voices);
  const under = new Float32Array(samples.length);
  const step = voice.length + Math.round(0.3 * SAMPLE_RATE);
  for (let at = 0; voice.length && at < under.length; at += step) under.set(voice.subarray(0, under.length - at), at);
  const gain = (rms(samples) || 1e-4) / 10 ** (snrDb / 20) / (rms(under) || 1e9); // no voice: nothing added
  const out = new Float32Array(samples.length);
  for (let i = 0; i < out.length; i++) out[i] = Math.max(-1, Math.min(1, samples[i] + gain * under[i]));
  return out;
}

/**
 * The median pitch of a voice in Hz (60–400 Hz), from the autocorrelation of its loudest 40 ms frames; null when no
 * frame is clearly voiced. Coarse, but enough to tell two people apart (#75 picks the other voice by it).
 */
export function medianPitch(samples: Float32Array, sampleRate = SAMPLE_RATE) {
  const frame = Math.round(0.04 * sampleRate);
  const minLag = Math.floor(sampleRate / 400);
  const maxLag = Math.ceil(sampleRate / 60);
  const frames: { at: number; level: number }[] = [];
  for (let at = 0; at + frame + maxLag <= samples.length; at += frame) frames.push({ at, level: rms(samples.subarray(at, at + frame)) });
  const loud = frames.sort((a, b) => b.level - a.level).slice(0, Math.ceil(frames.length / 3)).filter((f) => f.level > 1e-3);
  const pitches: number[] = [];
  const corr = new Float64Array(maxLag + 1);
  for (const { at } of loud) {
    const x = samples.subarray(at, at + frame + maxLag);
    let e0 = 0;
    for (let i = 0; i < frame; i++) e0 += x[i] * x[i];
    let best = 0;
    for (let lag = minLag; lag <= maxLag; lag++) {
      let sum = 0;
      let e = 0;
      for (let i = 0; i < frame; i++) {
        sum += x[i] * x[i + lag];
        e += x[i + lag] * x[i + lag];
      }
      corr[lag] = sum / (Math.sqrt(e0 * e) || 1);
      best = Math.max(best, corr[lag]);
    }
    if (best < 0.6) continue; // not clearly periodic: unvoiced or noise
    // The first peak near the best, not a multiple of the period (an octave too low).
    for (let lag = minLag + 1; lag < maxLag; lag++) {
      if (corr[lag] >= 0.9 * best && corr[lag] >= corr[lag - 1] && corr[lag] >= corr[lag + 1]) {
        pitches.push(sampleRate / lag);
        break;
      }
    }
  }
  if (!pitches.length) return null;
  pitches.sort((a, b) => a - b);
  return pitches[Math.floor(pitches.length / 2)];
}
