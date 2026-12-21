// Per-mic profiles: a named set of speech-detection settings saved on this computer (`profiles.json`, lib/profiles.ts),
// assigned to a mic slot when each mic has its own settings (Settings.micMode 'perMic'), with the model that mic uses.
// Made by hand, or by a mic's calibration (#83, POST /calibrate/profile). No audio is ever kept in one.
import type { MicTuning } from './config.ts';
import type { ProfileCalibration } from './calibration.ts';

export interface Profile {
  /** Stays the same across renames: what a mic's assignment names. */
  id: string;
  /** Unique on this computer, ignoring letter case, diacritics and repeated spaces ("Ana" and "ana" clash). */
  name: string;
  /** The mic's speech-detection settings; the other live settings stay the room's. */
  tuning: MicTuning;
  /**
   * The model the mic uses (an id of lib/models.ts MODELS), or null for the room's model. A model this computer cannot
   * run (a profile file copied from a Mac) also means the room's model, without changing the file.
   */
  model: string | null;
  /** ISO times. */
  created: string;
  updated: string;
  /** Made by a calibration: when, on which mic, how the mic heard the person, and the verdict. Absent when made by hand. */
  calibration?: ProfileCalibration;
}

/** Why a change to the profiles was refused; the page words it. */
export type ProfileRefusalCode = 'name-empty' | 'name-too-long' | 'name-taken' | 'not-found' | 'too-many' | 'not-saved' | 'model-unknown';

/** The profiles file: a version, for a later change of shape, and the profiles in the order they were made. */
export interface ProfilesFile {
  version: 1;
  profiles: Profile[];
}
