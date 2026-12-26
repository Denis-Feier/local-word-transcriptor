// What test/helpers.ts hands the test suites, as far as several of them use it. Phase 1 of docs/typescript-migration.md;
// the shapes one file alone uses live in that file since Phase 5.

export interface StartServerOptions {
  /** The model to start with; null starts without MODEL (the saved or default one). */
  model?: string | null;
  /** Extra environment; a value of undefined removes the variable. */
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  /** Cap every file the server writes at this many blocks (ulimit -f), like a disk that fills up. */
  maxFileBlocks?: number | null;
  /** Return once the model is ready (default), or as soon as the server listens, while its model still loads. */
  until?: 'ready' | 'listening';
  /** The app's folder, when it is not this one: another version (test/quality.ts). */
  root?: string;
}

/** startServer(): an isolated server.ts with its own settings and transcripts folders. */
export interface TestServer {
  port: number;
  pid: number | undefined;
  /** How the server process ended, once it has. */
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** Its scratch folder; stop() removes it. */
  dir: string;
  url: string;
  ws(query?: string): string;
  /** Everything it printed so far. */
  log(): string;
  transcripts: string;
  settingsFile: string;
  /** Its per-mic profiles (PROFILES_FILE), in the same scratch folder. */
  profilesFile: string;
  /** Where its calibration recordings go (CALIBRATION_DIR), inside `dir`. */
  calibration: string;
  stop(): Promise<void>;
}

/** One final line as test/stream-wav.ts prints it. */
export interface StreamedFinal {
  id: number;
  /** 1-based, as printed. */
  mic: number;
  start: number;
  end: number;
  ms: number;
  /** The model that wrote it (each mic can have its own). */
  model: string;
  text: string;
}

/** streamWav(). */
export interface StreamResult {
  finals: StreamedFinal[];
  /** The mic (1-based) of each live guess. */
  partials: number[];
  code: number | null;
  out: string;
  timedOut: boolean;
  seconds: number;
}

/** One connection to the ElevenLabs stand-in, as it records it. */
export interface FakeConnection {
  index: number;
  key: string | string[] | undefined;
  query: Record<string, string>;
  /** Everything received, 16-bit. */
  audio: Int16Array;
  /** Samples per message. */
  chunks: number[];
  previousText: (string | null)[];
  commits: number;
  committed: boolean;
  closed: boolean;
}

/** fakeElevenLabs(). */
export interface FakeElevenLabs {
  url: string;
  connections: FakeConnection[];
  /** Resolves once the socket server has closed (with whatever its close callback was given). */
  close(): Promise<unknown>;
}

/** A request to the stand-in server's POST /calibrate/recording, as it came (#83). */
export interface FakeCalibrationPost {
  /** The query: mixed, name. */
  query: Record<string, string>;
  headers: import('node:http').IncomingHttpHeaders;
  body: Buffer;
}

/** fakeServer(): serves the page and sends it whatever a test wants. */
export interface FakeServer {
  url: string;
  /** To the newest connection that is still open; anything a test wants the page to get, a real message or not. */
  send(msg: object): void;
  /** WebSocket connections the page opened so far. */
  connections(): number;
  /** Ends every WebSocket connection, as a server restarting would: the page connects again (and is greeted again). */
  drop(): void;
  /**
   * true: no more heartbeats (sent every 5 s, as server.ts does), so the stand-in says nothing unless the test sends
   * something, as a frozen server whose connection stays open (D6); false: heartbeats again.
   */
  quiet(on: boolean): void;
  /** Every JSON message the pages sent (not their audio), oldest first. */
  received: any[];
  /** What the pages sent, oldest first: 'audio' for each chunk of audio, else the JSON message's type. */
  sequence: string[];
  /** Every POST /calibrate/recording (Keep, or a test of the route), in order. */
  posts: FakeCalibrationPost[];
  /** The answers to the next POSTs, first first, one with `held` sent once it settles; with none left, 200 and a SavedRecording at once. */
  answers: { status: number; body: object; held?: Promise<unknown> }[];
  /** How long the next GET /calibrate/script answers wait, in ms, first first; with none left, at once. */
  scriptDelays: number[];
  /** Every POST /calibrate (the analysis), in order. */
  analyses: FakeCalibrationPost[];
  /** What the next analyses answer, first first; with none left, a start line, progress and fakeSummary()'s result. */
  analysisPlans: FakeAnalysisPlan[];
  /** Analyses the page closed before their last line (its Cancel). */
  analysesClosed(): number;
  /** Every POST /calibrate/profile's JSON, in order. */
  profilePosts: any[];
  /** The answers to the next POST /calibrate/profile, first first; with none left, 200 and the profile saved (id p1, p2…). */
  profileAnswers: { status: number; body: object }[];
  /** The calibration's saves in the order they came: 'profile' (POST /calibrate/profile) and 'recording' (Keep). */
  saves: ('profile' | 'recording')[];
  close(): Promise<unknown>;
}

/**
 * How the stand-in answers one POST /calibrate: a refusal (status and body), or lines of JSON (CalibrationLine), each
 * gapMs after the one before; with `open`, the answer stays open after its lines, until the page closes it.
 */
export interface FakeAnalysisPlan {
  status?: number;
  body?: object;
  lines?: object[];
  gapMs?: number;
  open?: boolean;
}

export type CaseStatus = 'pass' | 'fail' | 'known' | 'skip';

export interface TestCase {
  id: string;
  title: string;
  status: CaseStatus;
  detail: string;
}

/** suite(): pass/fail bookkeeping; finish() writes the JSON result run-all.ts collects. */
export interface Suite {
  check(id: string, title: string, ok: boolean, detail?: string, opts?: { known?: boolean }): boolean;
  skip(id: string, title: string, reason: string): void;
  finish(): void;
}

/** What a suite writes to TEST_RESULT. */
export interface SuiteResult {
  name: string;
  cases: TestCase[];
}
