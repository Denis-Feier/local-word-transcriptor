// Per-mic profiles: named speech-detection settings and a model, saved on this computer, in `profiles.json` beside
// `.settings.json` (PROFILES_FILE). Every change is checked here and written at once, whole, so a crash or a full disk never leaves
// half a file; a change that cannot be written is refused and nothing changes. Names are unique, ignoring letter
// case, diacritics and repeated spaces. Which mic uses which profile is in `.settings.json` (server.ts).
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { sanitizeMicTuning } from './tuning.ts';
import type { MicTuning } from '../types/config.ts';
import type { Profile, ProfileRefusalCode, ProfilesFile } from '../types/profile.ts';
import type { ProfileCalibration } from '../types/calibration.ts';

export const MAX_PROFILES = 100;
export const MAX_NAME = 60;

/** A change the store would not make, with a code the page words and an English message for logs and tools. */
export class ProfileRefusal extends Error {
  code: ProfileRefusalCode;
  constructor(code: ProfileRefusalCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** A name as it is shown and saved: no control characters, one space between words, no spaces around it. */
export const cleanName = (name: unknown) => String(name ?? '').normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();

/** What two names must not share: "Ana", "ana" and "ANA " are one name, so are "Ștefan" and "Stefan". */
export const nameKey = (name: string) => cleanName(name).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** What a calibration left in a profile, if it is whole (a file edited by hand may hold anything): else undefined. */
export function sanitizeCalibration(raw: any): ProfileCalibration | undefined {
  if (!raw || typeof raw !== 'object' || typeof raw.at !== 'string' || Number.isNaN(Date.parse(raw.at))) return undefined;
  if (!finite(raw.noiseDb) || !finite(raw.speechAboveNoiseDb) || (raw.verdict !== 'room' && raw.verdict !== 'own')) return undefined;
  const mic = Number.isInteger(raw.mic) && raw.mic >= 0 && raw.mic < 16 ? raw.mic : null;
  const model = typeof raw.model === 'string' && raw.model ? raw.model.slice(0, 100) : null;
  const round = (x: number) => Math.round(x * 10) / 10;
  // Kept as the ISO time it reads as: a page could send any text Date.parse takes, of any length.
  return { at: new Date(raw.at).toISOString(), mic, noiseDb: round(raw.noiseDb), speechAboveNoiseDb: round(raw.speechAboveNoiseDb), verdict: raw.verdict, model };
}

/** isModel: whether a profile may name this model (the server: the models this computer can run). */
type Options = { now?: () => Date; newId?: () => string; isModel?: (id: string) => boolean };

export class ProfileStore {
  file: string;
  profiles: Profile[];
  /** Why the file could not be read at start. The first change keeps a copy of it (`<file>.unreadable`) before saving. */
  loadError: string | null;
  #now: () => Date;
  #newId: () => string;
  #isModel: (id: string) => boolean;

  /** `room`: the room's settings, which fill in a saved profile's missing or unreadable values. */
  constructor(file: string, room: MicTuning, { now = () => new Date(), newId = randomUUID, isModel = () => true }: Options = {}) {
    this.file = file;
    this.#now = now;
    this.#newId = newId;
    this.#isModel = isModel;
    this.loadError = null;
    this.profiles = this.#load(room);
  }

  /** The saved profiles, oldest first: copies, so a caller cannot change them by accident. */
  list(): Profile[] {
    return this.profiles.map((p) => ({ ...p, tuning: { ...p.tuning }, ...(p.calibration && { calibration: { ...p.calibration } }) }));
  }

  get(id: string | null | undefined): Profile | null {
    return (id && this.profiles.find((p) => p.id === id)) || null;
  }

  /**
   * A new profile: `values` over the room's settings (`room`), and the room's model unless it names one. `calibration`:
   * what the calibration that made it measured (kept only when whole).
   */
  create({ name, tuning, model, calibration }: { name: unknown; tuning?: Record<string, unknown> | undefined; model?: unknown; calibration?: unknown }, room: MicTuning): Profile {
    if (this.profiles.length >= MAX_PROFILES) throw new ProfileRefusal('too-many', `At most ${MAX_PROFILES} profiles can be saved. Delete one first.`);
    const at = this.#now().toISOString();
    const measured = sanitizeCalibration(calibration);
    const profile: Profile = { id: this.#newId(), name: this.#checkName(name), tuning: sanitizeMicTuning(tuning, room), model: this.#checkModel(model, null), created: at, updated: at, ...(measured && { calibration: measured }) };
    this.#commit([...this.profiles, profile]);
    return profile;
  }

  /** Rename it, or change its settings (only the values given) or its model (null: the room's). */
  update(id: string, { name, tuning, model }: { name?: unknown; tuning?: Record<string, unknown> | undefined; model?: unknown }): Profile {
    const old = this.get(id);
    if (!old) throw new ProfileRefusal('not-found', 'That profile is not saved here any more.');
    const profile: Profile = {
      ...old,
      name: name === undefined ? old.name : this.#checkName(name, id),
      tuning: sanitizeMicTuning(tuning, old.tuning),
      model: this.#checkModel(model, old.model),
      updated: this.#now().toISOString(),
    };
    this.#commit(this.profiles.map((p) => (p.id === id ? profile : p)));
    return profile;
  }

  remove(id: string): Profile {
    const old = this.get(id);
    if (!old) throw new ProfileRefusal('not-found', 'That profile is not saved here any more.');
    this.#commit(this.profiles.filter((p) => p.id !== id));
    return old;
  }

  /** The name, cleaned, if no other profile has it. */
  #checkName(raw: unknown, id?: string) {
    const name = cleanName(raw);
    if (!name) throw new ProfileRefusal('name-empty', 'A profile needs a name.');
    if (name.length > MAX_NAME) throw new ProfileRefusal('name-too-long', `A profile's name has at most ${MAX_NAME} characters.`);
    const key = nameKey(name);
    const other = this.profiles.find((p) => p.id !== id && nameKey(p.name) === key);
    if (other) throw new ProfileRefusal('name-taken', `A profile named "${other.name}" is already saved. Pick another name.`);
    return name;
  }

  /** The model asked for: `old` when none is given, null for the room's, or a model this computer can run. */
  #checkModel(model: unknown, old: string | null) {
    if (model === undefined) return old;
    if (model === null) return null;
    if (typeof model !== 'string' || !this.#isModel(model)) throw new ProfileRefusal('model-unknown', `There is no model "${String(model).slice(0, 60)}" here.`);
    return model;
  }

  /** Write `profiles` whole (a temporary file, then renamed over the old one), and only then use them. */
  #commit(profiles: Profile[]) {
    const body: ProfilesFile = { version: 1, profiles };
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      // A file that could not be read (edited by hand, cut short) may still hold profiles someone wants: keep it.
      if (this.loadError && fs.existsSync(this.file)) fs.copyFileSync(this.file, `${this.file}.unreadable`);
      fs.writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`);
      fs.renameSync(tmp, this.file);
    } catch (err: any) {
      fs.rmSync(tmp, { force: true });
      throw new ProfileRefusal('not-saved', `The profiles could not be saved: ${err.message}`);
    }
    this.profiles = profiles;
    this.loadError = null;
  }

  /**
   * The saved profiles. A missing file is no profiles. An entry without an id or a usable name is left out, as is one
   * whose name another entry has already (someone edited the file by hand); values out of range are brought in range.
   */
  #load(room: MicTuning): Profile[] {
    let parsed: any;
    try {
      parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (err: any) {
      if (err.code !== 'ENOENT') {
        this.loadError = err.message;
        console.error(`Could not read the profiles (${this.file}): ${err.message}`);
      }
      return [];
    }
    const out: Profile[] = [];
    const keys = new Set<string>();
    for (const entry of Array.isArray(parsed?.profiles) ? parsed.profiles : []) {
      const name = cleanName(entry?.name).slice(0, MAX_NAME);
      const key = nameKey(name);
      if (typeof entry?.id !== 'string' || !entry.id || !name || keys.has(key) || out.some((p) => p.id === entry.id)) continue;
      keys.add(key);
      const at = typeof entry.created === 'string' ? entry.created : new Date(0).toISOString();
      // A model is kept as it is, even one this computer cannot run: the server uses the room's model for it.
      const model = typeof entry.model === 'string' && entry.model ? entry.model : null;
      const calibration = sanitizeCalibration(entry.calibration);
      out.push({ id: entry.id, name, tuning: sanitizeMicTuning(entry.tuning, room), model, created: at, updated: typeof entry.updated === 'string' ? entry.updated : at, ...(calibration && { calibration }) });
      if (out.length === MAX_PROFILES) break;
    }
    return out;
  }
}
