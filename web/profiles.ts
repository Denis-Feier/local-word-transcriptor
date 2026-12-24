// Per-mic settings in the page (step 4 of the plan "Per-mic settings and calibration profiles"). Settings › Microphones
// picks the mode: the same settings for every mic (the room's, as before), or each mic its own profile, with a menu per
// mic. Settings › Profiles lists the saved profiles and makes one from the room's settings, edits, renames and deletes
// them. With each mic its own, every mic's row in the main window gets a square button after its device menu, which
// opens a menu of the profiles, and a line under it that says which profile and model the mic uses.
//
// The server keeps the profiles (profiles.json, lib/profiles.ts) and which mic uses which (server.ts); this module
// shows what it says (micSettings, micModels) and sends the changes (types/protocol.ts). A change the server refuses
// (a name already taken) is shown on the form that asked, by its ref. No browser dialogs: a delete asks in place.
import { FIELDS } from './settings.js';
import type { MicMode, MicTuning, MicTuningKey, TuningRanges } from '../types/config.ts';
import type { Profile } from '../types/profile.ts';
import type { TranscriberStatus } from '../types/engine.ts';
import type { DetectorName } from '../types/audio.ts';
import type { ClientMessage, MicModelsMessage, MicSettingsMessage, ModelInfo, ProfileDoneMessage, ProfileRefusedMessage, TuningMessage } from '../types/protocol.ts';

export interface ProfilesHooks {
  send(msg: ClientMessage): void;
  /** Open Settings at one of its sections, the one given scrolled into view. */
  openSettings(section: HTMLElement): void;
  /**
   * What the mics show changed. `rows`: the mode changed, so each mic's button and line come or go: draw the mics'
   * rows again. Otherwise the buttons and lines were written in place and only what the page shows from the mics'
   * models (the footer) needs a look.
   */
  onChange(rows: boolean): void;
  /** Open the calibration (/?calibrate) for this mic slot (0-based), or for whoever when null. */
  calibrate(mic: number | null): void;
}

export interface ProfilesView {
  readonly mode: MicMode;
  setMicSettings(msg: MicSettingsMessage): void;
  setMicModels(msg: MicModelsMessage): void;
  setModels(models: ModelInfo[], room: string | null): void;
  /** A download's progress changed in the models list given to setModels (its `progress`). */
  progressed(): void;
  setTuning(msg: TuningMessage): void;
  setDetector(name: DetectorName): void;
  /** How many mics are used now (Mic 1 first). */
  setMics(count: number): void;
  /** The server's answer to a change this window asked for. */
  answer(msg: ProfileDoneMessage | ProfileRefusedMessage): void;
  /** A new connection to the server: nothing this window asked for before it will be answered. */
  connected(): void;
  /** With each mic its own: what mic `mic`'s row in the main window gets after its device menu (its button, its line). */
  micParts(mic: number): HTMLElement[];
  /** After the mics' rows were drawn again: an open menu follows its mic's new button, or closes when it has none. */
  rowsDrawn(): void;
  /** The model mic `mic` uses now (its profile's, or the room's); null before the server said. */
  modelOf(mic: number): string | null;
  /** The new-profile form, for mic `mic` when given (it gets the profile once saved). */
  newProfile(mic?: number): void;
}

const MIC_KEYS: readonly MicTuningKey[] = ['vadThreshold', 'silenceMs', 'minSpeechMs', 'maxSegmentSec'];
const MAX_NAME = 60; // lib/profiles.ts MAX_NAME
const ROOM = ''; // "the room's settings" (a profile id of null), and "the room's model", in the menus

const micName = (mic: number) => `Mic ${mic + 1}`;
const listNames = (names: string[]) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0] ?? '');
/** As lib/profiles.ts compares names: letter case, diacritics and repeated spaces ignored. */
const nameKey = (name: string) => name.normalize('NFC').replace(/\s+/g, ' ').trim().normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
/** A profile's initials for its mic's button: "Ana Pop" AP, "ana" AN. */
const initials = (name: string) => {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? '').slice(0, 2);
  return letters.toUpperCase();
};
const fieldOf = (key: MicTuningKey) => FIELDS.find((f) => f.key === key) as (typeof FIELDS)[number]; // every mic key has a slider

/** A small sliders picture for a mic on the room's settings (drawn in the text's colour). */
const SLIDERS = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true"><path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"/><path d="M14 4v4M8 10v4M16 16v4"/></svg>';

/** The words for a model's state on a mic's line: nothing once ready; how far its download is while it downloads. */
function stateWords(status: TranscriberStatus | undefined, model: ModelInfo | null) {
  if (!status || status.state === 'ready' || status.state === 'idle') return '';
  if (status.state === 'loading') return 'loading…';
  if (!/not downloaded/i.test(status.message)) return 'could not start';
  return model && model.progress !== null ? `downloading ${Math.floor(model.progress * 100)}%` : 'not downloaded';
}

/**
 * A menu's options as given. When it offers the same choices it keeps its options and only their words change, so a
 * menu in use keeps the focus and stays open while a download's progress or a profile's new name comes in.
 */
function fillOptions(select: HTMLSelectElement, options: [label: string, value: string][], value: string) {
  const same = select.options.length === options.length && options.every(([, v], i) => select.options[i].value === v);
  if (same) {
    options.forEach(([label], i) => {
      if (select.options[i].text !== label) select.options[i].text = label;
    });
  } else select.replaceChildren(...options.map(([label, v]) => new Option(label, v)));
  if (select.value !== value) select.value = value;
}

interface Form {
  el: HTMLFormElement;
  /** The profile edited; null for a new one. */
  id: string | null;
  /** The mic that gets a new profile once it is saved. */
  forMic: number | null;
  ref: string;
}

export function createProfiles(root: HTMLElement, { send, openSettings, onChange, calibrate }: ProfilesHooks): ProfilesView {
  const $ = <T extends HTMLElement = HTMLElement>(sel: string): T => root.querySelector(sel) as T;
  const profilesSection = $('.sec-profiles');
  const modeTiles = [...root.querySelectorAll<HTMLButtonElement>('[data-mic-mode]')];
  const assignEl = $('#micAssign');
  const warningEl = $('#modelWarning');
  const listEl = $('#profileList');
  const newButton = $<HTMLButtonElement>('#newProfile');
  const calibrateButton = $<HTMLButtonElement>('#calibrateProfile');
  const speechNote = $('#speechNote');

  let mode: MicMode = 'shared';
  let assign: (string | null)[] = [];
  let profiles: Profile[] = [];
  let micModels: TranscriberStatus[] | null = null;
  let warning: string | null = null;
  let models: ModelInfo[] = [];
  let roomModel: string | null = null;
  let room: MicTuning | null = null;
  let ranges: TuningRanges | null = null;
  let detector: DetectorName | null = null;
  let mics = 1;
  let form: Form | null = null;
  let deleting: string | null = null; // the profile whose card asks "Delete?"
  /** Deleted here and not answered yet: their cards are gone at once, and come back if the server refuses. */
  const removing = new Set<string>();
  /** A card's note: why the server did not delete it. */
  const notes = new Map<string, string>();
  let refs = 0;
  /** Changes asked for and not answered yet: what to do once done (assign the new profile, download its model). */
  const pending = new Map<string, { forMic: number | null; install: string | null; removing?: string }>();
  /** Each mic's button and line in the main window, as micParts made them last: changes are written into them. */
  const parts = new Map<number, { button: HTMLButtonElement; line: HTMLElement }>();

  const profileOf = (mic: number) => (mode === 'perMic' ? profiles.find((p) => p.id === assign[mic]) ?? null : null);
  const modelInfo = (id: string | null) => models.find((m) => m.id === id) ?? null;
  const modelLabel = (id: string | null) => modelInfo(id)?.label ?? id ?? '';
  const usersOf = (id: string) => (mode === 'perMic' ? assign.map((a, mic) => (a === id && mic < mics ? mic : -1)).filter((mic) => mic >= 0) : []);

  // ---------- Settings › Microphones: the mode, and each mic's profile ----------

  function setMode(next: MicMode) {
    if (next === mode) return;
    send({ type: 'micMode', mode: next }); // the server answers every window with micSettings
  }

  modeTiles.forEach((tile) => {
    tile.addEventListener('click', () => setMode(tile.dataset.micMode as MicMode));
    tile.addEventListener('keydown', (e) => {
      const step = ({ ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 } as Record<string, number>)[e.key];
      if (!step) return;
      e.preventDefault();
      const next = modeTiles[(modeTiles.indexOf(tile) + step + modeTiles.length) % modeTiles.length];
      next.focus();
      setMode(next.dataset.micMode as MicMode);
    });
  });

  /** A mic's row in Settings › Microphones: its tile, a menu of the profiles and its line (filled by renderMics). */
  function assignRow(mic: number) {
    const row = document.createElement('div');
    row.className = 'assign-row';
    row.dataset.slot = String(mic + 1);
    const tile = document.createElement('span');
    tile.className = 'mic-tile';
    tile.setAttribute('aria-hidden', 'true');
    tile.textContent = String(mic + 1);
    const select = document.createElement('select');
    select.setAttribute('aria-label', `${micName(mic)}'s profile`);
    select.addEventListener('change', () => send({ type: 'assign', mic, profile: select.value || null }));
    const line = document.createElement('p');
    line.className = 'assign-line';
    row.append(tile, select, line);
    return row;
  }

  /** What a mic's line says: its profile (or the room's settings), its model, and the model's state when not ready. */
  function micLineText(mic: number) {
    const profile = profileOf(mic);
    const status = micModels?.[mic];
    const words = [profile ? profile.name : 'Room\'s settings'];
    if (status?.model) words.push(modelLabel(status.model));
    const state = stateWords(status, modelInfo(status?.model ?? null));
    if (state) words.push(state);
    return words.join(' · ');
  }

  /** A mic's line, in the main window or in Settings: its words, marked when its model is the cloud's or not ready. */
  function paintLine(line: HTMLElement, mic: number) {
    const status = micModels?.[mic];
    const model = modelInfo(status?.model ?? null);
    const text = micLineText(mic);
    if (line.textContent !== text) line.textContent = text;
    line.classList.toggle('cloud', Boolean(model?.cloud));
    line.classList.toggle('pending', Boolean(stateWords(status, model)));
  }

  function renderMics() {
    for (const tile of modeTiles) {
      const on = tile.dataset.micMode === mode;
      tile.setAttribute('aria-checked', String(on));
      tile.tabIndex = on ? 0 : -1;
    }
    assignEl.hidden = mode !== 'perMic';
    // Written into the rows already there: a mic's menu in use keeps the focus, and stays open, when the server speaks.
    const count = mode === 'perMic' ? mics : 0;
    while (assignEl.children.length > count) assignEl.lastElementChild?.remove();
    const choices: [string, string][] = [['Room\'s settings', ROOM], ...profiles.map((p): [string, string] => [p.name, p.id])];
    for (let mic = 0; mic < count; mic++) {
      const row = (assignEl.children[mic] as HTMLElement | undefined) ?? assignEl.appendChild(assignRow(mic));
      fillOptions(row.querySelector('select') as HTMLSelectElement, choices, assign[mic] ?? ROOM);
      paintLine(row.querySelector('.assign-line') as HTMLElement, mic);
    }
    warningEl.textContent = warning ?? '';
    warningEl.hidden = !warning;
    speechNote.textContent = mode === 'perMic'
      ? 'The room\'s settings: for every mic without a profile, and where a new profile starts. Changes apply immediately and are remembered.'
      : 'Changes apply immediately and are remembered. Adjust them while the person is speaking.';
  }

  // ---------- Settings › Profiles: the list, a new one, edit, delete ----------

  const fmt = (key: MicTuningKey, value: number) => fieldOf(key).format(value);

  function summary(p: Profile) {
    return `Threshold ${fmt('vadThreshold', p.tuning.vadThreshold)} · pause ${fmt('silenceMs', p.tuning.silenceMs)} · ignore under ${fmt('minSpeechMs', p.tuning.minSpeechMs)} · longest ${fmt('maxSegmentSec', p.tuning.maxSegmentSec)}`;
  }

  function card(p: Profile) {
    const el = document.createElement('div');
    el.className = 'profile';
    el.dataset.id = p.id;
    const head = document.createElement('div');
    head.className = 'profile-head';
    const name = document.createElement('strong');
    name.className = 'profile-name';
    name.textContent = p.name;
    head.append(name);
    const users = usersOf(p.id);
    if (users.length) {
      const used = document.createElement('span');
      used.className = 'profile-used';
      used.setAttribute('role', 'img'); // a screen reader says the label of a span only when it has a role
      used.setAttribute('aria-label', `Used by ${listNames(users.map(micName))}`);
      for (const mic of users) {
        const chip = document.createElement('span');
        chip.className = 'chip';
        chip.dataset.slot = String(mic + 1);
        chip.textContent = String(mic + 1);
        chip.setAttribute('aria-hidden', 'true');
        used.append(chip);
      }
      head.append(used);
    }
    const sum = document.createElement('p');
    sum.className = 'profile-sum';
    sum.textContent = summary(p);
    const model = document.createElement('p');
    model.className = 'profile-model';
    model.textContent = `Model: ${p.model ? modelLabel(p.model) : `the room's (${modelLabel(roomModel) || 'none yet'})`}`;
    if (modelInfo(p.model)?.cloud) model.classList.add('cloud');
    el.append(head, sum, model);
    if (p.calibration) {
      // Made by a calibration: when, and on which mic; "edited since" once changed by hand after it was saved (the
      // calibration's own time is earlier: the person read the result and typed the name before saving).
      const cal = document.createElement('p');
      cal.className = 'profile-cal';
      const day = new Date(p.calibration.at).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
      const edited = Date.parse(p.updated) > Date.parse(p.created) + 1000;
      cal.textContent = `Calibrated ${day}${p.calibration.mic !== null ? ` on ${micName(p.calibration.mic)}` : ''}${edited ? ', edited since' : ''}`;
      el.append(cal);
    }
    const actions = document.createElement('div');
    actions.className = 'profile-actions';
    if (deleting === p.id) {
      // A delete asks here, not in a browser dialog: what happens to the mics that use it, then Delete or Keep.
      el.classList.add('asking');
      const ask = document.createElement('p');
      ask.className = 'profile-ask';
      ask.setAttribute('role', 'alert');
      ask.textContent = users.length
        ? `Delete ${p.name}? ${listNames(users.map(micName))} ${users.length > 1 ? 'go' : 'goes'} back to the room's settings.`
        : `Delete ${p.name}?`;
      actions.append(button('Delete profile', 'confirm-delete', 'danger'), button('Keep', 'keep'));
      el.append(ask);
    } else {
      const note = notes.get(p.id);
      if (note) {
        const why = document.createElement('p');
        why.className = 'profile-ask';
        why.setAttribute('role', 'alert');
        why.textContent = note;
        el.append(why);
      }
      actions.append(button('Edit', 'edit'), button('Delete', 'delete'));
    }
    el.append(actions);
    return el;
  }

  function button(label: string, act: string, cls = 'ghost') {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.dataset.act = act;
    b.textContent = label;
    return b;
  }

  function renderList() {
    const focusAct = (document.activeElement as HTMLElement | null)?.closest?.('.profile') ? (document.activeElement as HTMLElement).dataset.act : null;
    const focusId = (document.activeElement as HTMLElement | null)?.closest?.<HTMLElement>('.profile')?.dataset.id ?? null;
    if (form?.id && !profiles.some((p) => p.id === form?.id)) closeForm(); // deleted meanwhile (another window)
    if (deleting && !profiles.some((p) => p.id === deleting)) deleting = null;
    for (const id of removing) if (!profiles.some((p) => p.id === id)) removing.delete(id);
    const shown = profiles.filter((p) => !removing.has(p.id));
    const items: HTMLElement[] = [];
    if (form && form.id === null) items.push(form.el);
    for (const p of shown) items.push(form?.id === p.id ? form.el : card(p));
    if (!shown.length && !form) {
      const empty = document.createElement('p');
      empty.className = 'drawer-note profile-empty';
      empty.textContent = 'No profiles yet. A profile is a named set of speech settings, with a model, for one person or mic. Make one from the room\'s settings, then give it to a mic under Microphones.';
      items.push(empty);
    }
    // The open form is never taken out of the list, or its field would lose the focus and its menu close: the rest goes,
    // and the new cards go in around it.
    for (const node of [...listEl.children]) if (!items.includes(node as HTMLElement)) node.remove();
    items.forEach((item, i) => {
      if (listEl.children[i] !== item) listEl.insertBefore(item, listEl.children[i] ?? null);
    });
    newButton.hidden = Boolean(form && form.id === null);
    // A card drawn again keeps the focus on the same button (Delete → the question's buttons: Delete profile).
    if (focusId && !form?.el.contains(document.activeElement)) {
      const again = listEl.querySelector<HTMLElement>(`.profile[data-id="${CSS.escape(focusId)}"] [data-act="${focusAct === 'delete' ? 'confirm-delete' : focusAct === 'keep' || focusAct === 'confirm-delete' ? 'delete' : focusAct}"]`);
      again?.focus();
    }
  }

  listEl.addEventListener('click', (e) => {
    const b = (e.target as Element).closest<HTMLElement>('[data-act]');
    const id = b?.closest<HTMLElement>('.profile')?.dataset.id;
    if (!b || !id) return;
    const act = b.dataset.act;
    notes.delete(id);
    if (act === 'edit') openForm(id);
    else if (act === 'delete') {
      deleting = id;
      renderList();
      focusOn(id, 'confirm-delete'); // a click need not focus the button it pressed (Safari, a click from code)
    } else if (act === 'keep') {
      deleting = null;
      renderList();
      focusOn(id, 'delete');
    } else if (act === 'confirm-delete') {
      // The card goes at once, the focus to the next card's Edit (else the one before, else New profile).
      const shown = profiles.filter((p) => !removing.has(p.id));
      const at = shown.findIndex((p) => p.id === id);
      const next = shown[at + 1] ?? shown[at - 1];
      const ref = nextRef();
      pending.set(ref, { forMic: null, install: null, removing: id });
      deleting = null;
      removing.add(id);
      renderList();
      if (next) focusOn(next.id, 'edit');
      if (!listEl.contains(document.activeElement) && !newButton.hidden) newButton.focus();
      send({ type: 'deleteProfile', id, ref });
    }
  });

  const focusOn = (id: string, act: string) => listEl.querySelector<HTMLElement>(`.profile[data-id="${CSS.escape(id)}"] [data-act="${act}"]`)?.focus();
  const nextRef = () => `p${++refs}`;

  /** The model menu of a profile: the room's model first, then every model this computer can run. */
  function modelOptions(current: string | null) {
    const options: [string, string][] = [[`Room's model${roomModel ? ` (${modelLabel(roomModel)})` : ''}`, ROOM]];
    for (const m of models) {
      const state = m.installed ? '' : m.progress !== null ? ` (downloading ${Math.floor(m.progress * 100)}%)` : ` (download ${m.download})`;
      options.push([`${m.label}${state}`, m.id]);
    }
    if (current && !models.some((m) => m.id === current)) options.push([`${current} (not on this computer: the room's model is used)`, current]);
    return options;
  }

  /** The open form's model menu and the note under it, after the models or a download's progress changed. */
  function refreshFormModel() {
    const select = form?.el.querySelector<HTMLSelectElement>('select[name="model"]');
    if (!form || !select) return;
    fillOptions(select, modelOptions(select.value || null), select.value);
    const note = form.el.querySelector('.pf-model-note') as HTMLElement;
    const text = modelNote(select.value);
    if (note.textContent !== text) note.textContent = text;
  }

  /** Under the model menu: what the chosen model means for this mic. */
  function modelNote(id: string) {
    const m = modelInfo(id || null);
    if (!m) return id ? 'This computer cannot run it, so the mic uses the room\'s model.' : 'The mic uses the model chosen in Options.';
    if (m.cloud) return `${m.label} sends the speech of every mic with this profile to the internet for transcription.`;
    if (!m.installed && m.progress === null) return `Not downloaded yet: saving the profile starts the download (${m.download}).`;
    return m.notes;
  }

  function openForm(id: string | null, forMic: number | null = null) {
    if (form) closeForm(false);
    deleting = null;
    const p = id ? profiles.find((x) => x.id === id) ?? null : null;
    const values: MicTuning = p ? { ...p.tuning } : room ? { ...room } : { vadThreshold: 0.5, silenceMs: 700, minSpeechMs: 250, maxSegmentSec: 20 };
    const el = document.createElement('form');
    el.className = 'profile-form';
    el.noValidate = true;
    el.setAttribute('aria-label', p ? `Edit ${p.name}` : 'New profile');
    const title = document.createElement('p');
    title.className = 'profile-form-title';
    title.textContent = p ? `Edit ${p.name}` : forMic !== null ? `New profile for ${micName(forMic)}` : 'New profile';
    const nameField = document.createElement('label');
    nameField.className = 'pf-name';
    nameField.innerHTML = '<span>Name</span><input type="text" autocomplete="off" spellcheck="false">';
    const nameInput = nameField.querySelector('input') as HTMLInputElement;
    nameInput.maxLength = MAX_NAME;
    nameInput.value = p?.name ?? '';
    nameInput.placeholder = 'The person or the mic, e.g. Ana';
    const error = document.createElement('p');
    error.className = 'pf-error';
    error.setAttribute('role', 'alert');
    error.hidden = true;
    const note = document.createElement('p');
    note.className = 'drawer-note';
    note.textContent = p ? 'Mics that use it follow every change at once.' : 'It starts from the room\'s settings. Only these four are a mic\'s own; live text refresh and mic separation stay the room\'s.';
    el.append(title, nameField, error, note);
    for (const key of MIC_KEYS) {
      const f = fieldOf(key);
      const range = ranges?.[key];
      const wrap = document.createElement('div');
      wrap.className = 'setting';
      wrap.innerHTML = '<label><span></span><output></output></label><input type="range"><p class="setting-hint"></p>';
      (wrap.querySelector('span') as HTMLElement).textContent = f.label;
      const input = wrap.querySelector('input') as HTMLInputElement;
      const output = wrap.querySelector('output') as HTMLOutputElement;
      const id2 = `pf-${key}`;
      input.id = id2;
      (wrap.querySelector('label') as HTMLLabelElement).htmlFor = id2;
      if (range) Object.assign(input, { min: String(range.min), max: String(range.max), step: String(range.step) });
      input.name = key;
      input.value = String(values[key]);
      output.textContent = f.format(values[key]);
      (wrap.querySelector('.setting-hint') as HTMLElement).textContent = f.hint + (room ? ` The room's: ${f.format(room[key])}.` : '');
      input.addEventListener('input', () => (output.textContent = f.format(Number(input.value))));
      if (key === 'vadThreshold' && detector === 'energy') {
        input.disabled = true;
        wrap.classList.add('disabled');
      }
      el.append(wrap);
    }
    const modelField = document.createElement('label');
    modelField.className = 'field pf-model';
    modelField.innerHTML = '<span>Model</span>';
    const models = document.createElement('select');
    fillOptions(models, modelOptions(p?.model ?? null), p?.model ?? ROOM);
    models.name = 'model';
    modelField.append(models);
    const modelHint = document.createElement('p');
    modelHint.className = 'drawer-note pf-model-note';
    modelHint.textContent = modelNote(models.value);
    models.addEventListener('change', () => (modelHint.textContent = modelNote(models.value)));
    const actions = document.createElement('div');
    actions.className = 'profile-actions';
    const save = document.createElement('button');
    save.type = 'submit';
    save.className = 'primary';
    save.textContent = p ? 'Save changes' : 'Save profile';
    actions.append(save, button('Cancel', 'cancel'));
    el.append(modelField, modelHint, actions);

    const ref = nextRef();
    form = { el, id, forMic, ref };
    const showError = (text: string) => {
      error.textContent = text;
      error.hidden = !text;
      nameInput.setAttribute('aria-invalid', String(Boolean(text)));
    };
    nameInput.addEventListener('input', () => showError(''));
    el.addEventListener('submit', (e) => {
      e.preventDefault();
      const name = nameInput.value.replace(/\s+/g, ' ').trim();
      if (!name) return showError('A profile needs a name.');
      const taken = profiles.find((x) => x.id !== id && nameKey(x.name) === nameKey(name));
      if (taken) return showError(`A profile named "${taken.name}" is already saved. Pick another name.`);
      const tuning = Object.fromEntries(MIC_KEYS.map((key) => [key, Number((el.elements.namedItem(key) as HTMLInputElement).value)])) as MicTuning;
      const model = models.value || null;
      const chosen = modelInfo(model);
      const install = chosen && !chosen.installed && chosen.progress === null ? chosen.id : null;
      const msgRef = nextRef();
      form = { ...(form as Form), ref: msgRef };
      pending.set(msgRef, { forMic, install });
      save.disabled = true;
      if (id) send({ type: 'updateProfile', id, name, tuning, model, ref: msgRef });
      else send({ type: 'createProfile', name, tuning, model, ref: msgRef });
    });
    el.addEventListener('click', (e) => {
      if ((e.target as Element).closest('[data-act="cancel"]')) closeForm();
    });
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation(); // Esc closes the form, not Settings
        closeForm();
      }
    });
    (el as HTMLFormElement & { showError?: (t: string) => void }).showError = showError;
    renderList();
    nameInput.focus();
    el.scrollIntoView?.({ block: 'nearest' });
  }

  function closeForm(redraw = true) {
    const had = form;
    form = null;
    if (!redraw) return;
    renderList();
    // Back to what opened it: the profile's Edit button, or New profile.
    const back = had?.id ? listEl.querySelector<HTMLElement>(`.profile[data-id="${CSS.escape(had.id)}"] [data-act="edit"]`) : newButton;
    back?.focus();
  }

  newButton.addEventListener('click', () => openForm(null));
  calibrateButton.addEventListener('click', () => calibrate(null));

  // ---------- each mic's button and menu in the main window ----------

  let menu: HTMLElement | null = null;
  let menuMic = -1;
  let menuButton: HTMLButtonElement | null = null;

  function micButton(mic: number) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ghost mic-prof';
    b.dataset.forMic = String(mic);
    b.setAttribute('aria-haspopup', 'menu');
    b.setAttribute('aria-expanded', 'false');
    paintButton(b, mic);
    b.addEventListener('click', (e) => {
      e.preventDefault(); // inside the mic's <label>: the menu, not its device menu
      if (menu && menuMic === mic) closeMenu();
      else openMenu(mic, b);
    });
    return b;
  }

  /** A mic's button: its profile's initials, or the sliders for the room's settings. The same button stays (and its focus). */
  function paintButton(b: HTMLButtonElement, mic: number) {
    const profile = profileOf(mic);
    // With the initials the button shows, so that it can be pressed by voice as it reads ("click AP").
    b.setAttribute('aria-label', `${micName(mic)}'s profile: ${profile ? `${profile.name}, ${initials(profile.name)}` : 'room\'s settings'}`);
    b.title = `${micName(mic)}'s speech settings: ${profile ? profile.name : 'the room\'s'}`;
    b.classList.toggle('own', Boolean(profile));
    if (profile) {
      if (b.textContent !== initials(profile.name) || b.firstElementChild) b.textContent = initials(profile.name);
    } else if (!b.querySelector('svg')) b.innerHTML = SLIDERS;
  }

  function micLine(mic: number) {
    const line = document.createElement('span');
    line.className = 'mic-profile';
    paintLine(line, mic);
    return line;
  }

  /** The mics' buttons and lines in the main window, after what they show changed. */
  function refreshParts() {
    for (const [mic, { button, line }] of parts) {
      if (!button.isConnected) {
        parts.delete(mic);
        continue;
      }
      paintButton(button, mic);
      paintLine(line, mic);
    }
  }

  function menuItem(label: string, act: string, { checked, id }: { checked?: boolean; id?: string } = {}) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'menu-item';
    item.setAttribute('role', checked === undefined ? 'menuitem' : 'menuitemradio');
    if (checked !== undefined) item.setAttribute('aria-checked', String(checked));
    item.tabIndex = -1;
    item.dataset.act = act;
    if (id !== undefined) item.dataset.id = id;
    item.textContent = label;
    return item;
  }

  function openMenu(mic: number, anchor: HTMLButtonElement) {
    closeMenu(false);
    menuMic = mic;
    menuButton = anchor;
    menu = document.createElement('div');
    menu.className = 'mic-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', `${micName(mic)}'s profile`);
    menu.dataset.slot = String(mic + 1);
    fillMenu();
    menu.addEventListener('click', (e) => {
      const item = (e.target as Element).closest<HTMLElement>('[data-act]');
      if (item) choose(item);
    });
    menu.addEventListener('keydown', onMenuKey);
    document.body.append(menu);
    placeMenu();
    anchor.setAttribute('aria-expanded', 'true');
    const items = menuItems();
    (items.find((i) => i.getAttribute('aria-checked') === 'true') ?? items[0])?.focus();
  }

  /** The open menu's items, from the profiles and the mic's own now: an item that had the focus keeps it. */
  function fillMenu() {
    if (!menu) return;
    const mic = menuMic;
    const had = menu.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;
    const head = document.createElement('p');
    head.className = 'menu-head';
    head.textContent = `${micName(mic)} uses`;
    head.setAttribute('aria-hidden', 'true');
    const current = assign[mic] ?? null;
    const sep = document.createElement('div');
    sep.className = 'menu-sep';
    sep.setAttribute('role', 'separator');
    const profile = profileOf(mic);
    menu.replaceChildren(
      head,
      menuItem('Room\'s settings', 'assign', { checked: current === null, id: ROOM }),
      ...profiles.map((p) => menuItem(p.name, 'assign', { checked: current === p.id, id: p.id })),
      sep,
      menuItem(`Calibrate ${micName(mic)}…`, 'calibrate'),
      menuItem(`New profile for ${micName(mic)}…`, 'new'),
      ...(profile ? [menuItem(`Edit ${profile.name}…`, 'edit', { id: profile.id })] : []),
      menuItem('All profiles…', 'all'),
    );
    if (!had) return;
    const items = menuItems();
    const same = items.find((i) => i.dataset.act === had.dataset.act && i.dataset.id === had.dataset.id);
    (same ?? items.find((i) => i.getAttribute('aria-checked') === 'true') ?? items[0])?.focus();
  }

  const menuItems = () => [...(menu?.querySelectorAll<HTMLElement>('.menu-item') ?? [])];

  function placeMenu() {
    if (!menu || !menuButton) return;
    const r = menuButton.getBoundingClientRect();
    const width = Math.min(300, innerWidth - 16);
    menu.style.width = `${width}px`;
    menu.style.left = `${Math.max(8, Math.min(r.right - width, innerWidth - width - 8))}px`;
    const below = r.bottom + 6;
    const height = menu.offsetHeight;
    menu.style.top = `${below + height > innerHeight - 8 && r.top - 6 - height > 8 ? r.top - 6 - height : below}px`;
  }

  function closeMenu(focusBack = true) {
    if (!menu) return;
    menu.remove();
    menu = null;
    menuButton?.setAttribute('aria-expanded', 'false');
    if (focusBack && menuButton?.isConnected) menuButton.focus();
    menuButton = null;
    menuMic = -1;
  }

  function choose(item: HTMLElement) {
    const mic = menuMic;
    const act = item.dataset.act;
    closeMenu();
    if (act === 'assign') {
      const id = item.dataset.id || null;
      if (id !== (assign[mic] ?? null)) send({ type: 'assign', mic, profile: id });
    } else if (act === 'new') {
      openSettings(profilesSection);
      openForm(null, mic);
    } else if (act === 'edit' && item.dataset.id) {
      openSettings(profilesSection);
      openForm(item.dataset.id);
    } else if (act === 'calibrate') calibrate(mic);
    else if (act === 'all') openSettings(profilesSection);
  }

  function onMenuKey(e: KeyboardEvent) {
    const items = menuItems();
    const at = items.indexOf(document.activeElement as HTMLElement);
    const go = (i: number) => items[(i + items.length) % items.length]?.focus();
    if (e.key === 'ArrowDown') go(at + 1);
    else if (e.key === 'ArrowUp') go(at - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(items.length - 1);
    else if (e.key === 'Escape') closeMenu();
    else if (e.key === 'Tab') return closeMenu(false);
    else return;
    e.preventDefault();
    e.stopPropagation();
  }

  // A press anywhere else closes it; so does the window changing size (it is placed by its button).
  document.addEventListener('pointerdown', (e) => {
    if (menu && !menu.contains(e.target as Node) && !menuButton?.contains(e.target as Node)) closeMenu(false);
  }, true);
  window.addEventListener('resize', () => closeMenu(false));
  document.addEventListener('scroll', () => placeMenu(), true);

  // ---------- the server's messages ----------

  /** What the server said changed: Settings, the open menu and the mics' buttons and lines, written in place. */
  function changed(rows = false) {
    renderMics();
    renderList();
    fillMenu();
    placeMenu();
    if (!rows) refreshParts();
    onChange(rows);
  }

  return {
    get mode() {
      return mode;
    },
    setMicSettings(msg) {
      const was = mode;
      mode = msg.mode === 'perMic' ? 'perMic' : 'shared';
      assign = Array.isArray(msg.assign) ? [...msg.assign] : [];
      profiles = Array.isArray(msg.profiles) ? msg.profiles : [];
      if (mode !== 'perMic') closeMenu(false);
      changed(mode !== was);
    },
    setMicModels(msg) {
      micModels = Array.isArray(msg.mics) ? msg.mics : null;
      warning = msg.warning ?? null;
      changed();
    },
    setModels(list, active) {
      models = list;
      roomModel = active;
      changed();
      refreshFormModel();
    },
    progressed() {
      renderMics();
      refreshParts();
      refreshFormModel();
    },
    setTuning(msg) {
      room = Object.fromEntries(MIC_KEYS.map((key) => [key, msg.values[key]])) as MicTuning;
      ranges = msg.ranges;
    },
    setDetector(name) {
      detector = name;
    },
    setMics(count) {
      mics = Math.max(1, count);
      renderMics();
      renderList();
    },
    answer(msg) {
      const ref = msg.ref ?? '';
      const asked = pending.get(ref);
      pending.delete(ref);
      if (!asked && form?.ref !== ref) return; // another window's, or an answer already handled
      if (msg.type === 'profileRefused') {
        if (asked?.removing) {
          // Not deleted (it could not be saved): its card comes back and says why.
          removing.delete(asked.removing);
          notes.set(asked.removing, `Not deleted: ${msg.message}`);
          renderList();
        }
        if (form && form.ref === ref) {
          (form.el.querySelector('button[type="submit"]') as HTMLButtonElement).disabled = false;
          (form.el as HTMLFormElement & { showError?: (t: string) => void }).showError?.(msg.message);
          (form.el.querySelector('.pf-name input') as HTMLInputElement).focus();
        }
        return;
      }
      if (asked?.removing) removing.delete(asked.removing); // micSettings, without it, comes next
      if (asked?.install) send({ type: 'install', id: asked.install, select: false }); // a mic's own model: the room's stays
      if (msg.action === 'create' && asked && asked.forMic !== null) send({ type: 'assign', mic: asked.forMic, profile: msg.id });
      if (form && form.ref === ref) closeForm();
    },
    connected() {
      // A change asked for on the old connection, or dropped while there was none (send() drops it), is never
      // answered: the cards it hid come back, and the open form can be saved again.
      pending.clear();
      removing.clear();
      const save = form?.el.querySelector<HTMLButtonElement>('button[type="submit"]');
      if (save) save.disabled = false;
      renderList();
    },
    micParts(mic) {
      if (mode !== 'perMic') return [];
      const made = { button: micButton(mic), line: micLine(mic) };
      parts.set(mic, made);
      return [made.button, made.line];
    },
    rowsDrawn() {
      if (!menu) return;
      const again = document.querySelector<HTMLButtonElement>(`.mic-prof[data-for-mic="${menuMic}"]`);
      if (!again) return closeMenu(false);
      menuButton = again;
      again.setAttribute('aria-expanded', 'true');
      placeMenu();
    },
    modelOf(mic) {
      return micModels?.[mic]?.model ?? null;
    },
    newProfile(mic) {
      openSettings(profilesSection);
      openForm(null, mic ?? null);
    },
  };
}
