// The WebSocket contract between server.ts / lib/session.ts and web/app.ts, and the BroadcastChannel contract
// between the main window and its caption windows (/?display). Phase 1 of docs/typescript-migration.md: written from
// every send() site and the page's switch, and read against the PROT-* tests.
//
// Binary frames (page → server): Float32 PCM at 16 kHz. On /ws?mics each frame starts with a Uint32 mic count, then
// each mic's samples in turn, all from the same moment; other clients (test/stream-wav.ts) send plain mono audio.
import type { MicMode, MicTuning, Tuning, TuningPatch, TuningRanges } from './config.ts';
import type { Profile, ProfileRefusalCode } from './profile.ts';
import type { EngineKind, Tier } from './model.ts';
import type { TranscriberStatus } from './engine.ts';
import type { DetectorName } from './audio.ts';

// ---------- server → page ----------

/** One entry of the `models` message: a model as the Model menu shows it (server.ts modelsMessage). */
export interface ModelInfo {
  id: string;
  label: string;
  engine: EngineKind;
  tier: Tier;
  reason: string;
  size: string;
  /** What the download is ('1.1 GB'): `downloadSize` when the model is converted locally, else `size`. */
  download: string;
  notes: string;
  /** The audio leaves the computer: the page says so. */
  cloud: boolean;
  installed: boolean;
  /** Download progress 0..1 while it downloads, else null. */
  progress: number | null;
}

/** The models this computer can run, and the active one. Sent on connect and after every change. */
export interface ModelsMessage {
  type: 'models';
  active: string | null;
  models: ModelInfo[];
}

/** The transcriber's state (Transcriber.status()) plus the language; the first one of a connection names the detector. */
export interface StatusMessage extends TranscriberStatus {
  type: 'status';
  language: string;
  detector?: DetectorName;
}

/** The live settings: current values, defaults and slider ranges. Sent on connect and after every change. */
export interface TuningMessage {
  type: 'tuning';
  values: Tuning;
  defaults: Tuning;
  ranges: TuningRanges;
}

/** How many mics may be used at once (MAX_MICS). */
export interface MicsMessage {
  type: 'mics';
  max: number;
}

/** A model download advanced (whole percents only). */
export interface ProgressMessage {
  type: 'progress';
  id: string;
  progress: number;
}

/** Shown in the page's error bar. */
export interface ErrorMessage {
  type: 'error';
  message: string;
}

/** Someone started or stopped speaking on a mic; `id` is the sentence's. */
export interface VadMessage {
  type: 'vad';
  mic: number;
  speaking: boolean;
  id: number;
}

/** A live guess of the sentence `id` so far (with Steady live text, only the words two guesses agree on). */
export interface PartialMessage {
  type: 'partial';
  mic: number;
  id: number;
  /** Seconds since the session started. */
  start: number;
  text: string;
}

/**
 * The sentence `id` is over. With `text`, its final line; with `text: ''` the line is taken back (a click, the other
 * speaker heard through this mic, or a model error). A sentence dropped before it was transcribed carries only
 * mic, id and text; one that was transcribed carries its times, and the model and its time when it answered.
 */
export interface FinalMessage {
  type: 'final';
  mic: number;
  id: number;
  text: string;
  start?: number;
  end?: number;
  model?: string;
  ms?: number;
}

/** A transcript or audio file was opened; `name` is the transcript's stamp, which a reconnect sends back (`resume`). */
export interface FileMessage {
  type: 'file';
  kind: 'text' | 'audio';
  /** Audio files only: one per mic. */
  mic?: number;
  name: string;
  /** Relative to the server's working directory. */
  path: string;
}

/** The model is slower than the talk: lines are this many seconds late; 0 when it has caught up. */
export interface BehindMessage {
  type: 'behind';
  seconds: number;
}

/** The server turned saving audio off (a full disk): the page unticks the box. */
export interface ServerOptionsMessage {
  type: 'options';
  saveAudio: boolean;
}

/**
 * The per-mic settings, sent on connect and to every window after any change: the mode, each mic slot's profile (null:
 * the room's settings) and every saved profile.
 */
export interface MicSettingsMessage {
  type: 'micSettings';
  mode: MicMode;
  /** One entry per mic slot (MAX_MICS), Mic 1 first. */
  assign: (string | null)[];
  profiles: Profile[];
}

/**
 * The model each mic slot uses and how it is (loading, ready, error), sent on connect and when any of them changes.
 * With 'shared' settings, or a mic whose profile has no model, that is the room's model (the `status` message's).
 */
export interface MicModelsMessage {
  type: 'micModels';
  /** One entry per mic slot (MAX_MICS), Mic 1 first. */
  mics: TranscriberStatus[];
  /** The models loaded now, one copy each however many mics use it: the room's first. */
  loaded: string[];
  /** About how much memory the loaded models take (their size on disk), and how much this computer has, in MB. */
  needMb: number;
  totalMb: number;
  /** Set when more than one model is loaded: they may not fit in memory, or keep up together. */
  warning: string | null;
}

/** To the window that asked: its change to the profiles was made. `id` is the profile's (a new one's too). */
export interface ProfileDoneMessage {
  type: 'profileDone';
  action: 'create' | 'update' | 'delete';
  id: string;
  ref?: string;
}

/** To the window that asked: its change to the profiles was refused, and nothing changed. */
export interface ProfileRefusedMessage {
  type: 'profileRefused';
  code: ProfileRefusalCode;
  message: string;
  ref?: string;
}

/**
 * Sent to every connection every 5 s (server.ts HEARTBEAT_MS), whatever else is going on: a page that hears nothing at
 * all for a while knows the server has stopped answering although its connection is still open (D6, #101).
 */
export interface HeartbeatMessage {
  type: 'heartbeat';
}

export type ServerMessage =
  | ModelsMessage
  | StatusMessage
  | TuningMessage
  | MicsMessage
  | ProgressMessage
  | ErrorMessage
  | VadMessage
  | PartialMessage
  | FinalMessage
  | FileMessage
  | BehindMessage
  | ServerOptionsMessage
  | MicSettingsMessage
  | MicModelsMessage
  | ProfileDoneMessage
  | ProfileRefusedMessage
  | HeartbeatMessage;

// ---------- page → server ----------

/** The page's options for this connection; sent on connect and when a box is ticked. */
export interface ClientOptionsMessage {
  type: 'options';
  saveAudio?: boolean;
  steadyLive?: boolean;
}

/**
 * Sent right after (re)connecting (#10): carry on the transcript `name` (null if nothing was saved yet) and set the
 * clock to `samples` per mic already sent. Only before the connection's first audio.
 */
export interface ResumeMessage {
  type: 'resume';
  name: string | null;
  samples: number;
}

/**
 * Which device each mic holds now, Mic 1 first: a number per device, the page's own, the same for as long as the page
 * lives (no device id leaves the browser). Sent before the first audio of every capture. The server keeps each mic's
 * noise level by it (Session.setDevices): when a mic is taken out, the mics after it move up and keep their levels,
 * and a device chosen where another one was does not start with that one's. A mic's profile (micSettings' assign)
 * follows its device the same way (server.ts followDevices). A client that does not send it (the tests' players,
 * `stream-wav.ts`) has its levels and profiles kept by position, and so has one whose list is none (not whole
 * numbers from 0, or a device twice), from that list until its next good one. After a reconnect the page sends the
 * audio it kept meanwhile capture by capture, each after its own list.
 */
export interface DevicesMessage {
  type: 'devices';
  mics: number[];
}

/** Stop pressed: end the sentences being spoken now. */
export interface FlushMessage {
  type: 'flush';
}

/** Clear pressed: forget the context and start new files. */
export interface ResetMessage {
  type: 'reset';
}

/** Switch to an installed model. */
export interface SelectMessage {
  type: 'select';
  id: string;
}

/** Download a model; it is selected when done, unless `select` is false (a mic's own model: the room's stays). */
export interface InstallMessage {
  type: 'install';
  id: string;
  select?: boolean;
}

/** A slider moved (`values`), or Reset to defaults (`reset`). */
export interface TuningChangeMessage {
  type: 'tuning';
  values?: TuningPatch;
  reset?: boolean;
}

/** Same settings for every mic, or each mic its own. */
export interface MicModeMessage {
  type: 'micMode';
  mode: MicMode;
}

/** Give mic slot `mic` (0 = Mic 1) a profile, or the room's settings (null). */
export interface AssignMessage {
  type: 'assign';
  mic: number;
  profile: string | null;
}

/**
 * Save a new profile under a unique name. Settings left out are the room's at that moment; without a model (or with
 * null) its mics use the room's model. `ref` comes back on the answer (profileDone or profileRefused), so the window
 * can tell its own.
 */
export interface CreateProfileMessage {
  type: 'createProfile';
  name: string;
  tuning?: Partial<MicTuning>;
  model?: string | null;
  ref?: string;
}

/** Rename a profile, or change its settings or its model (null: the room's); mics that use it follow at once. */
export interface UpdateProfileMessage {
  type: 'updateProfile';
  id: string;
  name?: string;
  tuning?: Partial<MicTuning>;
  model?: string | null;
  ref?: string;
}

/** Delete a profile; mics that used it go back to the room's settings. */
export interface DeleteProfileMessage {
  type: 'deleteProfile';
  id: string;
  ref?: string;
}

export type ClientMessage =
  | ClientOptionsMessage
  | ResumeMessage
  | DevicesMessage
  | FlushMessage
  | ResetMessage
  | SelectMessage
  | InstallMessage
  | TuningChangeMessage
  | MicModeMessage
  | AssignMessage
  | CreateProfileMessage
  | UpdateProfileMessage
  | DeleteProfileMessage;

// ---------- shared by the server and the page ----------

/**
 * What spokenOrder() (web/order.ts) compares: the page's lines and the server's held lines both have these, so
 * the transcript and the .txt come out in one order (#7, #50).
 */
export interface Spoken {
  /** The connection's number; ids restart with every connection. Missing counts as 0. */
  connection?: number;
  /** Seconds since the session started. */
  start: number;
  id: number;
}

// ---------- main window ↔ caption windows (BroadcastChannel 'transcriber-captions') ----------

/** One line of the projector view: a final sentence or the one being spoken; `mic` only with several mics. */
export interface CaptionRow {
  /** The page's line key (connection and sentence id). */
  key: number;
  text: string;
  mic: number | null;
  /** The speaker's name, shown before the sentence (#78); none today. */
  who?: string;
}

/** What the projector view and the caption windows show (web/app.ts snapshot(), web/stage.ts update()). */
export interface StageSnapshot {
  /** The newest final lines, oldest first. */
  finals: CaptionRow[];
  /** The sentence being spoken on each mic, in key order. */
  partials: CaptionRow[];
  recording: boolean;
  speaking: boolean;
  /** A caption window with no main window to feed it. */
  waiting?: boolean;
}

export type CaptionMessage =
  /** A caption window opened, or answers `here`. */
  | { type: 'hello'; id: string }
  /** A caption window closed. */
  | { type: 'gone'; id: string }
  /** The main window (re)opened: caption windows say hello again. */
  | { type: 'here' }
  /** The main window closed: caption windows show "waiting". */
  | { type: 'bye' }
  /** The projector content, whenever it changes while a caption window listens. */
  | ({ type: 'snapshot' } & StageSnapshot);
