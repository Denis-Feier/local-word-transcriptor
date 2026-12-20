// Speech-detection settings that can be changed live from the page's Settings panel.
// The ranges here are the single source of truth: the page builds its sliders from them.
import type { Config, MicTuning, MicTuningKey, Tuning, TuningKey, TuningRange, TuningRanges, VadConfig } from '../types/config.ts';

export const TUNING = {
  vadThreshold: { min: 0.1, max: 0.9, step: 0.05 },
  silenceMs: { min: 300, max: 3000, step: 100 },
  minSpeechMs: { min: 100, max: 1000, step: 50 },
  maxSegmentSec: { min: 5, max: 28, step: 1 },
  partialEverySec: { min: 0.3, max: 2, step: 0.1 },
  crosstalkDb: { min: 3, max: 20, step: 1 },
} satisfies TuningRanges;

export const tuningFrom = (config: Config): Tuning => ({
  vadThreshold: config.vad.sileroThreshold,
  silenceMs: config.vad.silenceMs,
  minSpeechMs: config.vad.minSpeechMs,
  maxSegmentSec: config.vad.maxSegmentSec,
  partialEverySec: config.partialEverySec,
  crosstalkDb: config.crosstalkDb,
});

/** Clamp to range and snap to step; unknown keys and non-numbers are dropped. */
export function sanitizeTuning(values: Record<string, unknown> = {}): Partial<Tuning> {
  const out: Partial<Tuning> = {};
  for (const [key, { min, max, step }] of Object.entries(TUNING) as [TuningKey, TuningRange][]) {
    const v = Number(values?.[key]);
    if (values?.[key] === undefined || !Number.isFinite(v)) continue;
    out[key] = Number((Math.round(Math.min(max, Math.max(min, v)) / step) * step).toFixed(3));
  }
  return out;
}

/** Write tuning values into the shared config that sessions read. */
export function applyTuning(config: Config, t: Partial<Tuning>) {
  if (t.vadThreshold !== undefined) config.vad.sileroThreshold = t.vadThreshold;
  if (t.silenceMs !== undefined) config.vad.silenceMs = t.silenceMs;
  if (t.minSpeechMs !== undefined) config.vad.minSpeechMs = t.minSpeechMs;
  if (t.maxSegmentSec !== undefined) config.vad.maxSegmentSec = t.maxSegmentSec;
  if (t.partialEverySec !== undefined) config.partialEverySec = t.partialEverySec;
  if (t.crosstalkDb !== undefined) config.crosstalkDb = t.crosstalkDb;
}

/** The settings a mic can have of its own (a profile's); live text refresh and mic separation stay the room's. */
export const MIC_TUNING_KEYS: readonly MicTuningKey[] = ['vadThreshold', 'silenceMs', 'minSpeechMs', 'maxSegmentSec'];

/** The room's settings that a mic without a profile uses. */
export const micTuningFrom = (config: Config): MicTuning => ({
  vadThreshold: config.vad.sileroThreshold,
  silenceMs: config.vad.silenceMs,
  minSpeechMs: config.vad.minSpeechMs,
  maxSegmentSec: config.vad.maxSegmentSec,
});

/** `base` with the given values that are in range, clamped and snapped as sanitizeTuning() does; the rest are dropped. */
export function sanitizeMicTuning(values: Record<string, unknown> | undefined, base: MicTuning): MicTuning {
  const clean = sanitizeTuning(values ?? {});
  const out = { ...base };
  for (const key of MIC_TUNING_KEYS) if (clean[key] !== undefined) out[key] = clean[key];
  return out;
}

/** The voice-detection settings of a mic with these settings of its own. */
export const vadWith = (vad: VadConfig, t: MicTuning): VadConfig => ({
  ...vad,
  sileroThreshold: t.vadThreshold,
  silenceMs: t.silenceMs,
  minSpeechMs: t.minSpeechMs,
  maxSegmentSec: t.maxSegmentSec,
});
