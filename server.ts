import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { config, ROOT, MODELS_DIR } from './lib/config.ts';
import { MODELS, SILERO_VAD, isInstalled, isAvailable, installModel, download } from './lib/models.ts';
import { Transcriber } from './lib/transcriber.ts';
import { ModelPool } from './lib/model-pool.ts';
import { Session } from './lib/session.ts';
import { TUNING, tuningFrom, sanitizeTuning, applyTuning, micTuningFrom, vadWith } from './lib/tuning.ts';
import { ProfileRefusal, ProfileStore } from './lib/profiles.ts';
import { calibrationScript, SILENCE_SEC, FREE_TALK_SEC, MAX_SECONDS } from './lib/calibration-script.ts';
import { MAX_BYTES, Refusal, checkMarks, samplesOf, saveRecording, tooShort } from './lib/calibration-recording.ts';
import { calibrate, toSummary } from './lib/calibrate.ts';
import { SileroDetector, VadPool } from './lib/vad.ts';
import { resultToText } from './lib/text.ts';
import { SAMPLE_RATE } from './lib/wav.ts';
import type { MicMode, Settings, TuningPatch, VadConfig } from './types/config.ts';
import type { Profile } from './types/profile.ts';
import type { CalibrationLine, CalibrationProfileRefusal, CalibrationProfileSaved, CalibrationRefusal, Mark, ScriptResponse } from './types/calibration.ts';
import type { ClientMessage, MicModelsMessage, MicSettingsMessage, ModelsMessage, ServerMessage, StatusMessage, TuningMessage } from './types/protocol.ts';

const PUBLIC = path.join(ROOT, 'public');
const STATIC: Record<string, [file: string, type: string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/stage.js': ['stage.js', 'text/javascript; charset=utf-8'],
  '/settings.js': ['settings.js', 'text/javascript; charset=utf-8'],
  '/theme.js': ['theme.js', 'text/javascript; charset=utf-8'],
  '/mics.js': ['mics.js', 'text/javascript; charset=utf-8'],
  '/speaker.js': ['speaker.js', 'text/javascript; charset=utf-8'],
  '/backlog.js': ['backlog.js', 'text/javascript; charset=utf-8'],
  '/devices.js': ['devices.js', 'text/javascript; charset=utf-8'],
  '/profiles.js': ['profiles.js', 'text/javascript; charset=utf-8'],
  '/order.js': ['order.js', 'text/javascript; charset=utf-8'],
  '/calibrate.js': ['calibrate.js', 'text/javascript; charset=utf-8'],
  '/pcm-worklet.js': ['pcm-worklet.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  // The SENS themes (#77): the logo and the fonts, served from here so the app stays offline; the fonts' licences ship with them.
  '/logo.svg': ['logo.svg', 'image/svg+xml'],
  '/fonts/oswald-latin-600-normal.woff2': ['fonts/oswald-latin-600-normal.woff2', 'font/woff2'],
  '/fonts/oswald-latin-ext-600-normal.woff2': ['fonts/oswald-latin-ext-600-normal.woff2', 'font/woff2'],
  '/fonts/league-spartan-latin-400-normal.woff2': ['fonts/league-spartan-latin-400-normal.woff2', 'font/woff2'],
  '/fonts/league-spartan-latin-ext-400-normal.woff2': ['fonts/league-spartan-latin-ext-400-normal.woff2', 'font/woff2'],
  '/fonts/league-spartan-latin-600-normal.woff2': ['fonts/league-spartan-latin-600-normal.woff2', 'font/woff2'],
  '/fonts/league-spartan-latin-ext-600-normal.woff2': ['fonts/league-spartan-latin-ext-600-normal.woff2', 'font/woff2'],
  '/fonts/jetbrains-mono-latin-400-normal.woff2': ['fonts/jetbrains-mono-latin-400-normal.woff2', 'font/woff2'],
  '/fonts/jetbrains-mono-latin-ext-400-normal.woff2': ['fonts/jetbrains-mono-latin-ext-400-normal.woff2', 'font/woff2'],
  '/fonts/jetbrains-mono-latin-500-normal.woff2': ['fonts/jetbrains-mono-latin-500-normal.woff2', 'font/woff2'],
  '/fonts/jetbrains-mono-latin-ext-500-normal.woff2': ['fonts/jetbrains-mono-latin-ext-500-normal.woff2', 'font/woff2'],
  '/fonts/jetbrains-mono-latin-700-normal.woff2': ['fonts/jetbrains-mono-latin-700-normal.woff2', 'font/woff2'],
  '/fonts/jetbrains-mono-latin-ext-700-normal.woff2': ['fonts/jetbrains-mono-latin-ext-700-normal.woff2', 'font/woff2'],
  '/fonts/OFL-oswald.txt': ['fonts/OFL-oswald.txt', 'text/plain; charset=utf-8'],
  '/fonts/OFL-league-spartan.txt': ['fonts/OFL-league-spartan.txt', 'text/plain; charset=utf-8'],
  '/fonts/OFL-jetbrains-mono.txt': ['fonts/OFL-jetbrains-mono.txt', 'text/plain; charset=utf-8'],
};

const readSettings = (): Settings => {
  try {
    return JSON.parse(fs.readFileSync(config.settingsFile, 'utf8'));
  } catch {
    return {};
  }
};
/** Each key of patch replaces the saved one; a key set to undefined is removed from the file (Reset in the Settings panel). */
const writeSettings = (patch: { [K in keyof Settings]?: Settings[K] | undefined }) => {
  try {
    fs.mkdirSync(path.dirname(config.settingsFile), { recursive: true });
    fs.writeFileSync(config.settingsFile, JSON.stringify({ ...readSettings(), ...patch }, null, 2));
  } catch (err: any) {
    console.error(`Could not save settings: ${err.message}`);
  }
};

// Speech-detection tuning: environment variables give the defaults, the Settings panel overrides them.
const DEFAULT_TUNING = tuningFrom(config);
applyTuning(config, sanitizeTuning(readSettings().tuning));

// Models this computer can run; the rest are left out of the menu.
const AVAILABLE = MODELS.filter((m) => isAvailable(m, { whisperBin: config.whisper.bin }));
const findAvailable = (id: string) => AVAILABLE.find((m) => m.id === id);

const transcriber = new Transcriber(config);
const progress = new Map<string, number>(); // model id -> download fraction
const clients = new Set<(msg: ServerMessage) => void>();
const sessions = new Set<Session>();

const broadcast = (msg: ServerMessage) => {
  for (const send of clients) send(msg);
};

const modelsMessage = (): ModelsMessage => ({
  type: 'models',
  active: transcriber.model?.id ?? null,
  models: AVAILABLE.map((m) => ({
    id: m.id,
    label: config.inDocker && m.dockerSlow ? `${m.label} (slow in Docker)` : m.label,
    engine: m.engine,
    tier: m.tier, // 'recommended' | 'other': the menu's two groups (#28)
    reason: m.reason, // one line on why it is where it is in the ranking
    size: m.size,
    download: m.downloadSize ?? m.size,
    notes: config.inDocker && m.dockerSlow ? `${m.notes} Too slow for live use in Docker: no GPU there.` : m.notes,
    cloud: Boolean(m.cloud), // the page says that the audio leaves the computer
    installed: isInstalled(m),
    progress: progress.get(m.id) ?? null,
  })),
});

const statusMessage = (): StatusMessage => ({ type: 'status', ...transcriber.status(), language: config.language });

const tuningMessage = (): TuningMessage => ({ type: 'tuning', values: tuningFrom(config), defaults: DEFAULT_TUNING, ranges: TUNING });

function updateTuning({ values, reset }: { values?: TuningPatch; reset?: boolean }) {
  applyTuning(config, reset ? DEFAULT_TUNING : sanitizeTuning(values));
  writeSettings({ tuning: reset ? undefined : tuningFrom(config) });
  retuneAll();
  broadcast(tuningMessage());
}

// Per-mic settings: with micMode 'perMic', each mic slot uses the profile assigned to it (micProfiles, by slot), and a
// mic without one the room's settings; with 'shared' (the default), every mic uses the room's settings, as before.
// Profiles live in profiles.json (lib/profiles.ts), which mic uses which in .settings.json. Shared by every window.
const profiles = new ProfileStore(config.profilesFile, micTuningFrom(config), { isModel: (id) => Boolean(findAvailable(id)) });
const savedMics = readSettings();
let micMode: MicMode = savedMics.micMode === 'perMic' ? 'perMic' : 'shared';
const slots = () => Array.from({ length: config.maxMics }, (_, mic) => mic);
let micProfiles: (string | null)[] = slots().map((mic) => {
  const id = savedMics.micProfiles?.[mic];
  return typeof id === 'string' && profiles.get(id) ? id : null;
});

/** The profile mic slot `mic` uses now: none in 'shared' mode, or when none is assigned to it. */
const profileOf = (mic: number): Profile | null => (micMode === 'perMic' ? profiles.get(micProfiles[mic]) : null);

/** A mic's voice-detection settings, read by its session on every use. Mics past MAX_MICS never get audio. */
const micVad = (mic: number): VadConfig => {
  const profile = profileOf(mic);
  return profile ? vadWith(config.vad, profile.tuning) : config.vad;
};

const micSettingsMessage = (): MicSettingsMessage => ({ type: 'micSettings', mode: micMode, assign: [...micProfiles], profiles: profiles.list() });

// A model per mic: the room's model (the model menu's, `transcriber`) for every mic without one of its own, and one
// more loaded copy for each other model a mic's profile names (lib/model-pool.ts).
const pool = new ModelPool(transcriber, () => new Transcriber(config));

/** The model mic slot `mic` uses: its profile's, when it has one this computer can run, or null for the room's. */
const micModel = (mic: number): string | null => {
  const id = profileOf(mic)?.model ?? null;
  return id && findAvailable(id) ? id : null;
};

/** A mic's model, read by its session for every sentence. */
const micTranscriber = (mic: number) => pool.for(micModel(mic));

const micModelsMessage = (): MicModelsMessage => ({ type: 'micModels', mics: slots().map((mic) => pool.status(micModel(mic))), loaded: pool.loaded(), ...pool.memory() });

/** Load the models the mics use now, and let go of the ones none uses. */
function useModels() {
  pool.use(slots().map(micModel));
  broadcast(micModelsMessage());
}

/** Apply the settings to every open session (each also lets go of spare voice detectors no mic will want again). */
function retuneAll() {
  for (const session of sessions) session.retune();
}

function micSettingsChanged() {
  writeSettings({ micMode, micProfiles: [...micProfiles] });
  retuneAll();
  broadcast(micSettingsMessage());
  useModels();
}

function setMicMode(mode: unknown) {
  if (mode !== 'shared' && mode !== 'perMic') return;
  micMode = mode;
  micSettingsChanged();
}

function assignProfile(mic: unknown, id: unknown) {
  if (!Number.isInteger(mic) || (mic as number) < 0 || (mic as number) >= config.maxMics) return;
  if (id !== null && !(typeof id === 'string' && profiles.get(id))) return;
  micProfiles[mic as number] = id as string | null;
  micSettingsChanged();
}

/**
 * The page said which device each mic holds now (DevicesMessage, the page's own numbers): a profile follows its device,
 * not its place. With Mic 2 of three taken out, the page's Mic 3 becomes Mic 2 and keeps its profile, and the place it
 * left is emptied; a device chosen again gets back the profile it had on this connection. The first list of a
 * connection keeps the slots as saved (the page opens the mics it had), and a device not seen before takes the
 * profile of the place it lands in. As with the noise levels (Session.setDevices), a list that is none keeps the
 * profiles by place, and the next good one is taken as a first list. `known` is the connection's own: another page
 * numbers its devices its own way.
 */
function followDevices(known: Map<number, string | null>, before: number[], after: number[]) {
  if (after === before) return; // the session took no list (a closed connection)
  before.forEach((device, mic) => known.set(device, micProfiles[mic] ?? null));
  if (!before.length || !after.length) return;
  const next = micProfiles.map((id, mic) => {
    if (mic >= after.length) return mic < before.length ? null : id;
    const had = known.has(after[mic]) ? (known.get(after[mic]) as string | null) : id;
    return had && profiles.get(had) ? had : null; // a profile deleted since is gone
  });
  if (next.every((id, mic) => id === micProfiles[mic])) return;
  micProfiles = next;
  micSettingsChanged();
}

/**
 * Create, change or delete a profile for the window that asked (`send`): it gets profileDone or profileRefused, with
 * its `ref`, and every window the new settings. Mics follow a changed profile at once; a deleted one's mics go back to
 * the room's settings.
 */
function changeProfile(send: (msg: ServerMessage) => void, msg: Extract<ClientMessage, { type: 'createProfile' | 'updateProfile' | 'deleteProfile' }>) {
  const ref = typeof msg.ref === 'string' ? msg.ref.slice(0, 100) : undefined;
  const tuning = msg.type === 'deleteProfile' || !msg.tuning || typeof msg.tuning !== 'object' ? undefined : msg.tuning;
  const model = msg.type === 'deleteProfile' ? undefined : msg.model; // undefined: as it was (a new one: the room's)
  let profile: Profile;
  try {
    if (msg.type === 'createProfile') profile = profiles.create({ name: msg.name, tuning, model }, micTuningFrom(config));
    else if (msg.type === 'updateProfile') profile = profiles.update(String(msg.id), { name: msg.name, tuning, model });
    else {
      profile = profiles.remove(String(msg.id));
      micProfiles = micProfiles.map((id) => (id === profile.id ? null : id));
    }
  } catch (err: any) {
    if (!(err instanceof ProfileRefusal)) throw err;
    send({ type: 'profileRefused', code: err.code, message: err.message, ...(ref !== undefined && { ref }) });
    return;
  }
  const action = msg.type === 'createProfile' ? 'create' : msg.type === 'updateProfile' ? 'update' : 'delete';
  send({ type: 'profileDone', action, id: profile.id, ...(ref !== undefined && { ref }) });
  micSettingsChanged();
}

function selectModel(id: string) {
  if (!findAvailable(id)) return;
  // A calibration being analysed writes its sentences out only with the model it started with (never the cloud one):
  // it stops here, before another model gets a sentence. One that writes nothing out (no local model) goes on.
  if (analysing && withModel.has(analysing) && transcriber.model?.id !== id) analysing.abort(MODEL_CHANGED);
  writeSettings({ model: id });
  transcriber.select(id);
  broadcast(modelsMessage());
  useModels(); // a mic's own model that is the room's now is let go of; the room's old one may be a mic's own now
}

/** Download a model, then select it as the room's, unless it is for a mic (`select` false). */
async function install(id: string, select = true) {
  const model = findAvailable(id);
  if (!model || isInstalled(model) || progress.has(id)) return;
  progress.set(id, 0);
  broadcast(modelsMessage());
  let lastPct = 0;
  try {
    await installModel(model, (fraction) => {
      progress.set(id, fraction);
      const pct = Math.floor(fraction * 100);
      if (pct !== lastPct) {
        lastPct = pct;
        broadcast({ type: 'progress', id, progress: fraction });
      }
    });
    progress.delete(id);
    console.log(`  ✔ downloaded ${model.label}`);
    pool.retry(id);
    if (select) selectModel(id);
    else broadcast(modelsMessage());
  } catch (err: any) {
    progress.delete(id);
    broadcast({ type: 'error', message: `Download of ${model.label} failed: ${err.message}` });
    broadcast(modelsMessage());
  }
}

const MB = 1024 * 1024;

/** A meeting is being recorded: audio came on a connection, and Stop was not pressed since. */
const recordingNow = () => [...sessions].some((s) => s.heard && !s.stopped && !s.closed);

const sendJson = (res: http.ServerResponse, status: number, body: object, headers: http.OutgoingHttpHeaders = {}) =>
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache', ...headers }).end(JSON.stringify(body));

/** What a calibration route answers when it refuses: the status, and the reason in the page's terms. */
const refuser = (res: http.ServerResponse) => ({ status, code, message }: Refusal) => {
  const body: CalibrationRefusal = { error: code, message };
  sendJson(res, status, body, { Connection: 'close' }); // what is left of the body is not read
};

/**
 * The reading screens' recording, for POST /calibrate/recording and POST /calibrate: the body (16 kHz mono Float32)
 * and the marks (X-Marks: [{ id, start, end }]); ?mixed=1 when the mixed part was read. Refused from another website
 * (403), while a meeting records (409: the analysis needs the model, and a meeting comes first), when it is longer
 * than a calibration can be (413, before the body is read) and when the marks don't fit the script or the recording
 * (400). `use` gets a recording that passed every check.
 */
function receiveRecording(req: http.IncomingMessage, res: http.ServerResponse, url: URL, use: (recording: { samples: Float32Array; marks: Mark[]; mixed: boolean }) => void) {
  const refuse = refuser(res);
  if (!sameOrigin({ origin: req.headers.origin ?? '', req })) return refuse(new Refusal(403, 'forbidden', 'Only the app\'s own page can save or analyse a calibration.'));
  const tooLarge = new Refusal(413, 'too-large', `A calibration recording lasts at most ${MAX_SECONDS / 60} minutes.`);
  if (Number(req.headers['content-length']) > MAX_BYTES) return refuse(tooLarge);
  // A meeting being recorded: refused, but answered once the body is in, thrown away as it comes. The page is still
  // sending minutes of audio, and a connection closed under its upload fails its fetch ("Failed to fetch") instead of
  // showing why it was refused.
  const early = recordingNow() ? new Refusal(409, 'busy', 'A meeting is being recorded. Stop it first.') : null;
  const chunks: Buffer[] = [];
  let size = 0;
  req.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_BYTES) {
      if (!res.headersSent) refuse(tooLarge);
    } else if (!early) chunks.push(chunk);
  });
  req.on('end', () => {
    if (res.headersSent) return;
    if (early) return refuse(early);
    let recording;
    try {
      const samples = samplesOf(Buffer.concat(chunks));
      chunks.length = 0; // the chunks are copied: not kept in memory for as long as an analysis runs
      const mixed = url.searchParams.get('mixed') === '1';
      recording = { samples, mixed, marks: checkMarks(req.headers['x-marks'] as string | undefined, { mixed, seconds: samples.length / SAMPLE_RATE }) };
    } catch (err: any) {
      if (err instanceof Refusal) return refuse(err);
      return refuse(new Refusal(500, 'failed', err.message));
    }
    use(recording);
  });
}

/**
 * POST /calibrate/recording (#83, phase 2a, and the result screen's Keep): the recording saved into the calibration
 * folder for `npm run calibrate`, ?name= the person's name in the file names; the answer says where, and the command.
 */
function saveCalibration(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  receiveRecording(req, res, url, ({ samples, marks, mixed }) => {
    try {
      const saved = saveRecording(config.calibrationDir, { samples, marks, mixed, name: url.searchParams.get('name') ?? '' });
      console.log(`  Calibration recording saved: ${saved.wav} (${(samples.length / SAMPLE_RATE).toFixed(0)} s, ${marks.length} marks)`);
      sendJson(res, 200, saved);
    } catch (err: any) {
      console.error(`Could not save the calibration recording: ${err.message}`);
      refuser(res)(new Refusal(500, 'failed', err.message));
    }
  });
}

/** The analysis running now (one at a time: it runs the voice detector nine times and the model on every sentence). */
let analysing: AbortController | null = null;
/** The analyses that write their sentences out with the room's local model (the others go by the counts alone). */
const withModel = new WeakSet<AbortController>();
/** Why an analysis stopped early: the page closed the request (Cancel), or a meeting started. */
const CANCELLED = new Error('The page cancelled the analysis.');
const MEETING = new Error('A meeting started, so the analysis stopped. The recording is still on the calibration page: analyse it again after the meeting.');
const MODEL_CHANGED = new Error('The room\'s model was changed, so the analysis stopped: it writes the sentences out only with the model it started with. Analyse again.');

/**
 * POST /calibrate (#83, phase 2b): the reading screens' recording analysed here, with the room's settings to beat and
 * the room's model to write out the sentences (never the cloud model: a calibration sends nothing away, and then goes
 * by the counts alone). Besides receiveRecording's refusals: 409 while another analysis runs, 422 when too little was
 * read (tooShort). The answer is a stream of lines (CalibrationLine): progress, then the result's summary or an error.
 * Closing the request (the page's Cancel) stops the analysis; a meeting that starts meanwhile stops it too. Nothing is
 * stored: the recording is only in memory, and is saved only if the page sends it to POST /calibrate/recording (Keep).
 */
function analyseCalibration(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  const refuse = refuser(res);
  const another = () => new Refusal(409, 'analysing', 'Another calibration is being analysed. Wait for it to finish, or cancel it.');
  receiveRecording(req, res, url, async ({ samples, marks }) => {
    if (analysing) return refuse(another()); // checked once the recording is in, as the meeting's refusal is
    const short = tooShort(marks);
    if (short) return refuse(new Refusal(422, 'too-short', short));
    if (!fs.existsSync(config.vad.sileroModel)) return refuse(new Refusal(500, 'failed', 'A calibration needs the Silero voice detector, which is not here. Run "npm run setup".'));
    const controller = new AbortController();
    analysing = controller;
    // Cancelled: it stops at its next step (up to a detector run's time), and a new analysis may start at once.
    const cancel = () => {
      controller.abort(CANCELLED);
      if (analysing === controller) analysing = null;
    };
    res.on('close', cancel); // the page went away or pressed Cancel; after the last line the listener is gone
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-cache' });
    const line = (msg: CalibrationLine) => res.write(`${JSON.stringify(msg)}\n`);
    const model = transcriber.model;
    const local = Boolean(model && !model.cloud && transcriber.state === 'ready');
    let modelFailed = false;
    if (local) withModel.add(controller);
    line({ type: 'start', model: local ? (model?.label ?? null) : null, cloud: Boolean(model?.cloud) });
    const pool = new VadPool({ maxIdle: 0 }); // its own detectors, each freed after its run: none stays behind
    const started = Date.now();
    try {
      const result = await calibrate(samples, marks, {
        defaults: { vadThreshold: config.vad.sileroThreshold, silenceMs: config.vad.silenceMs, minSpeechMs: config.vad.minSpeechMs },
        detector: (threshold) => new SileroDetector({ model: config.vad.sileroModel, threshold, pool }),
        // The room's model as it is loaded, told the room's language; so the language part is not run (languageHint).
        // Only that model: once the room's model is another (selectModel stops the analysis too), no sentence is sent.
        transcribe: local ? async ({ samples: clip }) => {
          const same = () => transcriber.model?.id === model?.id && !transcriber.model?.cloud;
          if (!same()) controller.abort(MODEL_CHANGED);
          controller.signal.throwIfAborted();
          try {
            // Only that model writes it, also when its process dies and the sentence is sent again (#45): to the model
            // loaded next, which may be the one being switched to.
            const result = await transcriber.transcribe(clip, { fallback: true, only: model?.id ?? '' }); // local: there is a model
            if (result.model !== model?.id) controller.abort(MODEL_CHANGED); // not reached while `only` holds
            controller.signal.throwIfAborted();
            return resultToText(result);
          } catch (err: any) {
            if (err?.otherModel) controller.abort(MODEL_CHANGED);
            else if (!controller.signal.aborted) modelFailed = true;
            throw err;
          }
        } : null,
        allSentences: false, // the mixed and English sentences say nothing here without the language part
        model: local ? (model?.id ?? null) : null,
        languageHint: false,
        preRollMs: config.vad.preRollMs,
        maxSegmentSec: config.vad.maxSegmentSec,
        signal: controller.signal,
        onProgress: (stage, done, total) => {
          if (recordingNow()) controller.abort(MEETING);
          else line({ type: 'progress', stage, done, total });
        },
      });
      const summary = toSummary(result, marks);
      if (model?.cloud) summary.findings = summary.findings.map((f) => (f.code === 'no-model' ? { code: 'cloud-model' } : f));
      line({ type: 'result', summary });
      console.log(`  Calibration analysed in ${((Date.now() - started) / 1000).toFixed(1)} s: ${summary.verdict === 'own' ? 'own settings' : 'the room\'s settings suit'}.`);
    } catch (err: any) {
      const reason = controller.signal.reason;
      if (reason === CANCELLED) console.log('  Calibration analysis cancelled.');
      else if (reason === MEETING) line({ type: 'error', code: 'busy', message: MEETING.message });
      else if (reason === MODEL_CHANGED) {
        console.log('  Calibration analysis stopped: the room\'s model was changed.');
        line({ type: 'error', code: 'model-changed', message: MODEL_CHANGED.message });
      }
      else if (modelFailed) line({ type: 'error', code: 'model', message: `The speech model failed: ${err.message}` });
      else {
        console.error(`Calibration analysis failed: ${err.stack}`);
        line({ type: 'error', code: 'failed', message: err.message });
      }
    } finally {
      res.off('close', cancel);
      if (analysing === controller) analysing = null;
      res.end();
    }
  });
}

/**
 * POST /calibrate/profile (the per-mic plan's step 5): a calibration's result saved as a profile under a name no other
 * profile has (JSON: CalibrationProfileRequest), with the room's model, and given to a mic slot when `mic` is one: then
 * each mic has its own settings (micMode 'perMic'). Every window gets the new settings. 400 with the store's reason
 * (a name taken, empty or too long; too many profiles), 403 from another website, 500 when it could not be written.
 */
function saveCalibrationProfile(req: http.IncomingMessage, res: http.ServerResponse) {
  const refuse = (status: number, error: CalibrationProfileRefusal['error'], message: string) => sendJson(res, status, { error, message } satisfies CalibrationProfileRefusal, { Connection: 'close' });
  if (!sameOrigin({ origin: req.headers.origin ?? '', req })) return refuse(403, 'forbidden', 'Only the app\'s own page can save a calibration.');
  const chunks: Buffer[] = [];
  let size = 0;
  req.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size <= 16 * 1024) chunks.push(chunk);
    else if (!res.headersSent) refuse(413, 'bad-request', 'Too long for a profile.');
  });
  req.on('end', () => {
    if (res.headersSent) return;
    let body: any;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return refuse(400, 'bad-request', 'The profile is not JSON.');
    }
    const s = body?.settings;
    const number = (x: unknown) => typeof x === 'number' && Number.isFinite(x);
    if (!s || !number(s.vadThreshold) || !number(s.silenceMs) || !number(s.minSpeechMs)) return refuse(400, 'bad-request', 'The profile needs the three settings of a calibration.');
    const mic = body.mic === null || body.mic === undefined ? null : body.mic;
    if (mic !== null && !(Number.isInteger(mic) && mic >= 0 && mic < config.maxMics)) return refuse(400, 'bad-request', `There is no mic ${String(mic).slice(0, 10)} here.`);
    let profile: Profile;
    try {
      const tuning = { vadThreshold: s.vadThreshold, silenceMs: s.silenceMs, minSpeechMs: s.minSpeechMs };
      // The calibration says the mic it was recorded on, which may not be the one the profile is given to (or none).
      profile = profiles.create({ name: body.name, tuning, model: null, calibration: body.calibration }, micTuningFrom(config));
    } catch (err: any) {
      if (!(err instanceof ProfileRefusal)) throw err;
      return refuse(err.code === 'not-saved' ? 500 : 400, err.code, err.message);
    }
    // Each mic its own settings, turned on here: the profiles other mics had from before are back, and the page says so.
    let alsoOwn: CalibrationProfileSaved['alsoOwn'] = [];
    if (mic !== null) {
      micProfiles[mic] = profile.id;
      if (micMode !== 'perMic') {
        alsoOwn = micProfiles.flatMap((id, other) => {
          const had = other !== mic && id ? profiles.get(id) : undefined;
          return had ? [{ mic: other, name: had.name }] : [];
        });
      }
      micMode = 'perMic';
    }
    micSettingsChanged();
    console.log(`  Calibration saved as the profile "${profile.name}"${mic !== null ? `, given to Mic ${mic + 1}` : ''}.`);
    sendJson(res, 200, { id: profile.id, name: profile.name, mic, alsoOwn } satisfies CalibrationProfileSaved);
  });
}

/** This computer's own names: localhost (and a name under it), 127.x.x.x, [::1]. */
const LOOPBACK = /^(localhost|[\w.-]+\.localhost|127(\.\d{1,3}){3}|\[::1\])$/i;
/** The server listens on this computer only: its default, and the desktop app's. Docker's 0.0.0.0 takes other names. */
const LOCAL_ONLY = LOOPBACK.test(config.host) || config.host === '::1';

/**
 * The request names this server as this computer (its Host header). A server that listens on this computer only is
 * reached by no other name, except through DNS rebinding: a website whose own name was made to point at 127.0.0.1, so
 * that the browser takes this server for that website and lets the site's page use it, the WebSocket and the
 * calibration's save included (its Origin then matches the Host, so sameOrigin() alone lets it in). Refused here, before
 * anything else. A server listening on other interfaces (Docker) takes any name, as before.
 */
const servedName = (req: http.IncomingMessage) => {
  if (!LOCAL_ONLY) return true;
  try {
    return LOOPBACK.test(new URL(`http://${req.headers.host ?? ''}`).hostname);
  } catch {
    return false;
  }
};

const server = http.createServer((req, res) => {
  if (!servedName(req)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' }).end('This app answers only at its own address, such as http://localhost.');
    return;
  }
  const url = new URL(req.url as string, 'http://localhost'); // a request always has one
  // What the server's memory is made of, for the stress tests (#48): V8's heap, the memory V8 tracks outside it (audio
  // buffers), and, from the total, the native rest (an in-process model and its GPU buffers, the voice detectors).
  // Only with DEBUG, which the tests set.
  if (process.env.DEBUG && req.method === 'GET' && url.pathname === '/debug/memory') {
    const { rss, heapTotal, heapUsed, external, arrayBuffers } = process.memoryUsage();
    const mb = (x: number) => Math.round(x / MB);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' })
      .end(JSON.stringify({ rss: mb(rss), heapTotal: mb(heapTotal), heapUsed: mb(heapUsed), external: mb(external), arrayBuffers: mb(arrayBuffers) }));
    return;
  }
  // The reading screens of a speaker's calibration (/?calibrate, #83): the script they read out, and where they save.
  if (req.method === 'GET' && url.pathname === '/calibrate/script') {
    const body: ScriptResponse = { items: calibrationScript({ mixed: url.searchParams.get('mixed') === '1' }), silenceSec: SILENCE_SEC, freeTalkSec: FREE_TALK_SEC, maxSec: MAX_SECONDS };
    return sendJson(res, 200, body);
  }
  if (req.method === 'POST' && url.pathname === '/calibrate/recording') return saveCalibration(req, res, url);
  if (req.method === 'POST' && url.pathname === '/calibrate') return analyseCalibration(req, res, url);
  if (req.method === 'POST' && url.pathname === '/calibrate/profile') return saveCalibrationProfile(req, res);
  const entry = STATIC[url.pathname];
  if (req.method !== 'GET' || !entry) {
    res.writeHead(404).end('Not found');
    return;
  }
  fs.readFile(path.join(PUBLIC, entry[0]), (err, data) => {
    if (err) return res.writeHead(500).end(err.message);
    res.writeHead(200, { 'Content-Type': entry[1], 'Cache-Control': 'no-cache' }).end(data);
  });
});

// Only this server's own page may connect. Any website open in the browser could otherwise reach ws://localhost,
// switch to the cloud model and so send the room's audio off the computer. Tools that are not browsers send no Origin.
// The request must also name this computer (servedName): a rebound website's page has an Origin that matches its Host.
const sameOrigin = ({ origin, req }: { origin: string; req: http.IncomingMessage }) => {
  if (!servedName(req)) return false;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
};

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 1 << 20, verifyClient: sameOrigin });

wss.on('connection', (ws, req) => {
  // The page connects to /ws?mics and prefixes every audio frame with its number of mics;
  // other clients (test/stream-wav.ts) send plain mono audio.
  const framed = new URL(req.url as string, 'http://localhost').searchParams.has('mics');
  const send = (msg: ServerMessage) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  };
  const session = new Session({ send, transcriber, config, vadFor: micVad, transcriberFor: micTranscriber });
  clients.add(send);
  sessions.add(session);
  send(modelsMessage());
  send({ ...statusMessage(), detector: session.detector });
  send(tuningMessage());
  send({ type: 'mics', max: config.maxMics });
  send(micSettingsMessage());
  send(micModelsMessage());
  const deviceProfiles = new Map<number, string | null>(); // the profile each of this page's devices had (followDevices)

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      // Float32 PCM, 16 kHz. Copy out so the view is 4-byte aligned.
      const buf = data as Buffer; // ws hands binary frames over as one Buffer
      const bytes = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength - (buf.byteLength % 4));
      if (!framed) {
        session.audio(new Float32Array(bytes));
        return;
      }
      // Uint32 number of mics, then each mic's samples in turn.
      if (bytes.byteLength < 8) return;
      const count = new Uint32Array(bytes, 0, 1)[0];
      const samples = new Float32Array(bytes, 4);
      if (count < 1 || samples.length % count) return;
      const used = Math.min(count, config.maxMics);
      session.audio(samples.subarray(0, (samples.length / count) * used), used);
      return;
    }
    let msg: ClientMessage;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (msg.type === 'flush') session.flush();
    else if (msg.type === 'reset') session.reset();
    else if (msg.type === 'resume') session.resume(msg, [...sessions]);
    else if (msg.type === 'options') session.setOptions(msg);
    else if (msg.type === 'devices') {
      const before = session.devices;
      session.setDevices(msg.mics);
      followDevices(deviceProfiles, before, session.devices);
    }
    else if (msg.type === 'select') selectModel(msg.id);
    else if (msg.type === 'install') install(msg.id, msg.select !== false);
    else if (msg.type === 'tuning') updateTuning(msg);
    else if (msg.type === 'micMode') setMicMode(msg.mode);
    else if (msg.type === 'assign') assignProfile(msg.mic, msg.profile);
    else if (msg.type === 'createProfile' || msg.type === 'updateProfile' || msg.type === 'deleteProfile') changeProfile(send, msg);
  });

  ws.on('close', () => {
    clients.delete(send);
    sessions.delete(session);
    session.close();
  });
});

// A heartbeat to every page (D6, #101): a server that stops answering but keeps its connections open (its computer
// asleep, a hung process, a network that holds the socket) sends nothing at all, which the page notices (web/app.ts
// SILENT_MS) and says so, keeping its audio until the server answers again.
const HEARTBEAT_MS = 5000;
setInterval(() => broadcast({ type: 'heartbeat' }), HEARTBEAT_MS).unref();

transcriber.on('state', () => {
  broadcast(statusMessage());
  broadcast(micModelsMessage());
});
pool.on('state', () => broadcast(micModelsMessage()));

const onListenError = (err: NodeJS.ErrnoException) => {
  console.error(err.code === 'EADDRINUSE'
    ? `\n✖ Port ${config.port} is already in use. Is the transcriber already running in another terminal?\n  Stop it, or pick another port: PORT=${config.port + 1} npm start\n`
    : `\n✖ ${err.message}\n`);
  pool.kill();
  process.exit(1);
};
server.on('error', onListenError);
wss.on('error', onListenError); // ws re-emits the HTTP server's errors here and would crash without a listener

server.listen(config.port, config.host, async () => {
  console.log(`\n  Live transcriber (${config.language}) → http://localhost:${config.publicPort}\n`);

  if (config.vad.engine === 'silero' && !fs.existsSync(config.vad.sileroModel)) {
    console.log('  Downloading Silero VAD (0.6 MB) …');
    await download(SILERO_VAD.url, path.join(MODELS_DIR, SILERO_VAD.file)).catch((err: any) => {
      console.error(`  Could not download Silero VAD, using the loudness detector instead: ${err.message}`);
    });
  }

  const initial = process.env.MODEL ?? readSettings().model ?? config.defaultModel;
  const model = findAvailable(initial) ?? findAvailable(config.defaultModel) ?? AVAILABLE[0];
  if (!isInstalled(model)) {
    if (config.autoInstall) {
      console.log(`  Downloading ${model.label} (${model.downloadSize ?? model.size}) …`);
      install(model.id); // selects the model when done; the page shows the progress
      return;
    }
    console.log(`  ${model.label} is not downloaded. Run "npm run setup", or pick a model in the page.\n`);
    transcriber.select(model.id); // reports "not downloaded" to the page
    useModels();
    return;
  }
  console.log(`  Loading ${model.label} …`);
  await transcriber.select(model.id);
  if (transcriber.state === 'ready') console.log(`  ✔ ${transcriber.message}. Open the page and press Start.\n`);
  useModels(); // the mics' own models, after the room's: one load at a time at start
});

// A model loading in this process (transcribe.cpp) cannot be interrupted, and exit() under it never returns: the load's
// thread calls back into JavaScript while exit() waits for that thread (#62). So the load gets this long to end; the
// desktop app and Docker give the server 10 and 15 s.
const LOAD_WAIT_MS = 5000;
/** Ends the process; killed outright when a model is still loading in it (see above). */
const quit = () => {
  if (pool.loading) process.kill(process.pid, 'SIGKILL');
  process.exit(0);
};
/**
 * How long the last sentences may take to be written when the server stops: words are lost after that. A second or two
 * on most computers; on one slower than the speech, sentences still wait for their turn (GitHub's Mac: 3 to 24 s for
 * one, and closing took up to 12.5 s; the limit was 8 s until 2026-12-24, and ROOM-19 lost its sentence). The desktop
 * app waits a little longer than this (desktop/main.ts), and a second Ctrl+C or Quit does not wait.
 */
const LAST_WORDS_MS = 30000;
let stopping = false;
const shutdown = async () => {
  if (stopping) return quit(); // second Ctrl+C: quit immediately
  stopping = true;
  // Finish and save the sentence that was being spoken when the server was stopped.
  for (const session of sessions) session.close();
  // Nothing is heard from here on, so let the pages go now, not when the last sentence is written: each keeps its audio
  // from this moment, and sends it once a server is back (no new connection is taken here meanwhile).
  server.close();
  for (const ws of wss.clients) ws.close(1001, 'stopping');
  if (pool.busy) {
    console.log('\n  Saving the last sentence… (Ctrl+C again to quit now)');
    await pool.drain(LAST_WORDS_MS);
  }
  // Also a model being loaded (#62): its process is killed, which ends its load; a load in this process is waited for.
  pool.kill();
  const loading = pool.loading;
  if (loading) {
    console.log(`\n  Stopping while ${loading.model?.label} loads… (Ctrl+C again to quit now)`);
    await pool.loadEnded(LOAD_WAIT_MS);
  }
  quit();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
// Inside the desktop app this runs as an Electron utility process; the app asks for a clean stop by message
// (signals don't reach it reliably on Windows).
process.parentPort?.on('message', (e) => e.data === 'shutdown' && shutdown());
process.on('exit', () => pool.kill());
