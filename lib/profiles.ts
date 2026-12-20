// Per-mic profiles: named speech-detection settings saved on this computer, in `profiles.json` beside `.settings.json`
// (PROFILES_FILE). Every change is checked here and written at once, whole, so a crash or a full disk never leaves
// half a file; a change that cannot be written is refused and nothing changes. Names are unique, ignoring letter
// case, diacritics and repeated spaces. Which mic uses which profile is in `.settings.json` (server.ts).
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { sanitizeMicTuning } from './tuning.ts';
import type { MicTuning } from '../types/config.ts';
import type { Profile, ProfileRefusalCode, ProfilesFile } from '../types/profile.ts';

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

type Options = { now?: () => Date; newId?: () => string };

export class ProfileStore {
  file: string;
  profiles: Profile[];
  /** Why the file could not be read at start. The first change keeps a copy of it (`<file>.unreadable`) before saving. */
  loadError: string | null;
  #now: () => Date;
  #newId: () => string;

  /** `room`: the room's settings, which fill in a saved profile's missing or unreadable values. */
  constructor(file: string, room: MicTuning, { now = () => new Date(), newId = randomUUID }: Options = {}) {
    this.file = file;
    this.#now = now;
    this.#newId = newId;
    this.loadError = null;
    this.profiles = this.#load(room);
  }

  /** The saved profiles, oldest first: copies, so a caller cannot change them by accident. */
  list(): Profile[] {
    return this.profiles.map((p) => ({ ...p, tuning: { ...p.tuning } }));
  }

  get(id: string | null | undefined): Profile | null {
    return (id && this.profiles.find((p) => p.id === id)) || null;
  }

  /** A new profile: `values` over the room's settings (`room`). */
  create({ name, tuning }: { name: unknown; tuning?: Record<string, unknown> | undefined }, room: MicTuning): Profile {
    if (this.profiles.length >= MAX_PROFILES) throw new ProfileRefusal('too-many', `At most ${MAX_PROFILES} profiles can be saved. Delete one first.`);
    const at = this.#now().toISOString();
    const profile: Profile = { id: this.#newId(), name: this.#checkName(name), tuning: sanitizeMicTuning(tuning, room), created: at, updated: at };
    this.#commit([...this.profiles, profile]);
    return profile;
  }

  /** Rename it, or change its settings (only the values given). */
  update(id: string, { name, tuning }: { name?: unknown; tuning?: Record<string, unknown> | undefined }): Profile {
    const old = this.get(id);
    if (!old) throw new ProfileRefusal('not-found', 'That profile is not saved here any more.');
    const profile: Profile = {
      ...old,
      name: name === undefined ? old.name : this.#checkName(name, id),
      tuning: sanitizeMicTuning(tuning, old.tuning),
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
      out.push({ id: entry.id, name, tuning: sanitizeMicTuning(entry.tuning, room), created: at, updated: typeof entry.updated === 'string' ? entry.updated : at });
      if (out.length === MAX_PROFILES) break;
    }
    return out;
  }
}
