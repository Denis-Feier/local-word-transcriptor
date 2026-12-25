// Logic checks that need no speech model (seconds). The crosstalk, session and detector-reuse checks use the Silero
// voice detector (models/silero_vad.onnx) and are skipped without it. Case ids match TESTING.md.
//
//   node test/unit.ts
import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import path from 'node:path';
import { normalize, resultToText, contextTail } from '../lib/text.ts';
import { wordErrorRate, sharedWords } from '../lib/wer.ts';
import { TUNING, sanitizeTuning, applyTuning, tuningFrom, micTuningFrom, sanitizeMicTuning, vadWith, MIC_TUNING_KEYS } from '../lib/tuning.ts';
import { MAX_NAME, MAX_PROFILES, ProfileRefusal, ProfileStore, cleanName, nameKey } from '../lib/profiles.ts';
import { ModelPool, sizeMb } from '../lib/model-pool.ts';
import { encodeWav, decodeWav, WavWriter } from '../lib/wav.ts';
import { Segmenter } from '../lib/segmenter.ts';
import { EnergyDetector, SileroDetector, VadPool, createDetector, vadPool } from '../lib/vad.ts';
import { autoMarks, calibrate, renderReport as renderCalibration, choose, decide, fewerChanges, fewestShortMissedOf, linesPerMark, parseMarks, percentile, rank, replay, score, toLabels, toldLanguage, toSummary } from '../lib/calibrate.ts';
import type { Transcribe } from '../lib/calibrate.ts';
import { PLANTED, slips } from './planted.ts';
import { worse } from './quality.ts';
import { GITHUB, verdict } from './verdict.ts';
import { calibrationScript } from '../lib/calibration-script.ts';
import { CrosstalkGate } from '../lib/crosstalk.ts';
import { bandPowers, standsOut, REACH } from '../lib/voices.ts';
import { Session, fileStamp, fmtTime, shownPath } from '../lib/session.ts';
import { SteadyText } from '../lib/steady.ts';
import { Transcriber } from '../lib/transcriber.ts';
import { TranscribeCppEngine, describeDevice } from '../lib/engines/transcribe-cpp.ts';
import { SidecarEngine } from '../lib/engines/sidecar.ts';
import { WhisperCppEngine } from '../lib/engines/whisper-cpp.ts';
import { PythonNemoEngine } from '../lib/engines/python-nemo.ts';
import { SherpaOnnxEngine } from '../lib/engines/sherpa-onnx.ts';
import { ChildEngine } from '../lib/engines/child.ts';
import { config, ROOT, modelFile } from '../lib/config.ts';
import { MODELS, findModel, isAvailable, missingFiles, modelPath } from '../lib/models.ts';
import { PARAKEET_V3_LANGUAGES, convertNemoParakeet, quantizeQ8_0, toHalf } from '../lib/convert-parakeet.ts';
import { pythonShipped } from '../lib/python-env.ts';
import { lcsPairs, liveSteadiness, replacedWords, sumSteadiness, wordDelays } from '../lib/benchmark/metrics.ts';
import { withNoise, withGain, inRoom, silence as benchSilence, joinClips, rms, db, withVoice, medianPitch } from '../lib/benchmark/audio.ts';
import { machineInfo, describeMachine } from '../lib/benchmark/machine.ts';
import { loadClips, selectClips, clipSamples } from '../lib/benchmark/dataset.ts';
import { runModel, planStages, beforeFinal, liveSentenceStreamed, STAGES, CONDITIONS, SILENCE_INPUTS } from '../lib/benchmark/suite.ts';
import { renderReport } from '../lib/benchmark/report.ts';
import { parseArgs } from '../scripts/benchmark-suite.ts';
import { LATENCIES } from '../scripts/live-stream-bench.ts';
import {
  DEEP_FILTER, SHERPA_DENOISE, SHERPA_DENOISERS, VARIANTS, audioDir, batches, cleanInputs, runProgram, deepFilterArgs, deepFilterBuild, ensureDeepFilter, ensureSherpaModel, exportInputs, isSherpa, judgeGate,
  parseTimings, pickVoices, renderDenoiseReport, scoreTranscripts, sherpaArgs, transcribeAll, upgradeResult,
} from '../lib/benchmark/denoise.ts';
import type { SherpaVariant, Variant } from '../lib/benchmark/denoise.ts';
import { denoiseFiles, denoiserConfig, parseSherpaArgs } from '../lib/benchmark/sherpa-denoise.ts';
import type { OfflineSpeechDenoiserConfig } from 'sherpa-onnx-node';
import { parseArgs as denoiseArgs, GATE_MODELS, runSizes } from '../scripts/denoise-bench.ts';
import { VC_RUNTIME_DLLS, bundledModelFiles, fileVersion, pickRuntime } from '../scripts/bundle.ts';
import { APP_PORT, appPort, tryPort } from '../desktop/port.ts';
import { installedAsLocked, runInTurn } from './preflight.ts';
import { nameSlug, saveRecording, tooShort } from '../lib/calibration-recording.ts';
import { createBacklog, lostNote } from '../web/backlog.ts';
import { createDeviceNumbers } from '../web/devices.ts';
import { spokenOrder } from '../web/order.ts';
import { SR, FIXTURE, scratch, speakers, silence, concat, twoMics, sleep, suite, fakeElevenLabs, loadWav, saveWav, parseTopMem, capYoungGeneration, parseThermal, thermalPressure, coolDown, cooledWords, typedValue, startServer, freePort, whyNotStarted } from './helpers.ts';
import { FOUR_MIC_ROOM, MICS, Room, backlogCaught, finishedAfterDrop, fixtureClips, fourMicRoom, heatIn, heatWords, heavy, judge, keepsUp, loopOffset, loopTruth, loopTruthByWindow, meetingFrom, memoryCheck, seats, overlapAcross, serverMemoryOk, slowOverlapping, slowOverlappingMd, soakParts, truth, windowOffsets, windows } from './meeting.ts';
import type { Model, ParakeetConvert } from '../types/model.ts';
import type { OnCrash, TimedResult } from '../types/engine.ts';
import type { Vad } from 'sherpa-onnx-node';
import type { Detector } from '../types/audio.ts';
import type { GridPoint, LanguageReport, Mark } from '../types/calibration.ts';
import type { Config, VadConfig } from '../types/config.ts';

const t = suite('unit');

// ---------- text cleanup ----------
t.check('UNIT-TEXT-01', 'cedilla ş/ţ become comma-below ș/ț', normalize('Şi ţara şi ŢARA') === 'Și țara și ȚARA');
t.check('UNIT-TEXT-02', 'sound tags and music notes are removed', normalize('[Muzică] bună *râde* ziua ♪♪') === 'bună ziua', normalize('[Muzică] bună *râde* ziua ♪♪'));
t.check('UNIT-TEXT-03', 'missing space after a sentence is added; S.U.A. kept', normalize('ziua!Mă duc în S.U.A. mâine') === 'ziua! Mă duc în S.U.A. mâine');
t.check('UNIT-TEXT-04', 'a hallucinated sentence is dropped, real speech kept',
  resultToText({ text: 'Am stat două zile. Mulțumim pentru vizionare!' }) === 'Am stat două zile.');
const words10 = 'unu doi trei patru cinci șase șapte opt nouă zece';
const tail = contextTail(Array(10).fill(words10).join(' '), 50);
t.check('UNIT-TEXT-05', 'context for the next sentence is cut on a word boundary', tail.length <= 50 && tail.endsWith('zece') && words10.split(' ').includes(tail.split(' ')[0]), JSON.stringify(tail));

// ---------- word comparison ----------
t.check('UNIT-WER-01', 'word error rate', Math.abs(wordErrorRate('ana are mere', 'ana are pere') - 1 / 3) < 1e-9);
t.check('UNIT-WER-02', 'diacritic-blind word error rate', wordErrorRate('fată în casă', 'fata in casa', { diacritics: false }) === 0);
const shared = sharedWords('și de la munții carpați frumoși', 'am fost în munții carpați ieri');
t.check('UNIT-WER-03', 'shared words ignore one/two-letter words and keep order', shared.count === 2 && shared.ratio === 2 / 3, JSON.stringify(shared));
t.check('UNIT-WER-04', 'no shared words between unrelated sentences', sharedWords('vremea este frumoasă', 'cabana avea ferestre').count === 0);

// ---------- live settings ----------
const clean = sanitizeTuning({ vadThreshold: 0.93, silenceMs: 333, crosstalkDb: 99, unknown: 5, minSpeechMs: 'x' });
t.check('UNIT-TUNE-01', 'settings are clamped to range, snapped to step, unknown/invalid dropped',
  clean.vadThreshold === TUNING.vadThreshold.max && clean.silenceMs === 300 && clean.crosstalkDb === TUNING.crosstalkDb.max && !('unknown' in clean) && !('minSpeechMs' in clean), JSON.stringify(clean));
const cfg = structuredClone(config);
applyTuning(cfg, { vadThreshold: 0.35, silenceMs: 1200, minSpeechMs: 300, maxSegmentSec: 12, partialEverySec: 1, crosstalkDb: 5 });
const back = tuningFrom(cfg);
t.check('UNIT-TUNE-02', 'every setting round-trips through the config', back.vadThreshold === 0.35 && back.silenceMs === 1200 && back.minSpeechMs === 300 && back.maxSegmentSec === 12 && back.partialEverySec === 1 && back.crosstalkDb === 5, JSON.stringify(back));
t.check('UNIT-TUNE-03', 'every setting has a range for the Settings sliders', Object.keys(tuningFrom(config)).every((k) => TUNING[k]));

// ---------- per-mic profiles (lib/profiles.ts): named settings saved in profiles.json ----------
{
  const room = micTuningFrom(config);
  const dir = scratch('profiles');
  const file = path.join(dir, 'profiles.json');
  let clock = Date.parse('2026-12-19T10:00:00Z');
  let ids = 0;
  const opts = { now: () => new Date((clock += 1000)), newId: () => `p${++ids}` };
  const refused = (fn: () => unknown) => {
    try {
      fn();
      return null;
    } catch (err: any) {
      return err instanceof ProfileRefusal ? err.code : `threw ${err.message}`;
    }
  };

  // UNIT-PROF-01: the settings a mic can have of its own, filled in and kept in range.
  const filled = sanitizeMicTuning({ silenceMs: 1234, vadThreshold: 2, crosstalkDb: 5, partialEverySec: 1, junk: 'x' }, room);
  const vad = vadWith(config.vad, { vadThreshold: 0.35, silenceMs: 1100, minSpeechMs: 150, maxSegmentSec: 12 });
  t.check('UNIT-PROF-01', 'a mic\'s own settings: the four speech-detection values, clamped and snapped as the sliders are, the rest the room\'s; live text refresh and mic separation are never a mic\'s; vadWith() changes only those four in the detector\'s settings',
    MIC_TUNING_KEYS.join() === 'vadThreshold,silenceMs,minSpeechMs,maxSegmentSec' && Object.keys(filled).sort().join() === [...MIC_TUNING_KEYS].sort().join()
      && filled.silenceMs === 1200 && filled.vadThreshold === TUNING.vadThreshold.max && filled.minSpeechMs === room.minSpeechMs && filled.maxSegmentSec === room.maxSegmentSec
      && vad.sileroThreshold === 0.35 && vad.silenceMs === 1100 && vad.minSpeechMs === 150 && vad.maxSegmentSec === 12 && vad.preRollMs === config.vad.preRollMs && vad.engine === config.vad.engine,
    `${JSON.stringify(filled)}; detector ${JSON.stringify({ t: vad.sileroThreshold, pause: vad.silenceMs, min: vad.minSpeechMs, max: vad.maxSegmentSec })}`);

  // UNIT-PROF-02: names are unique, whatever their letter case, diacritics and spaces.
  const store = new ProfileStore(file, room, opts);
  const ana = store.create({ name: '  Ana   Pop ', tuning: { silenceMs: 1100 } }, room);
  const clashes = ['ana pop', 'ANA POP', 'Ană Pop', 'Ana\tPop'].map((name) => refused(() => store.create({ name }, room)));
  const stefan = store.create({ name: 'Ștefan' }, room);
  const others = [
    refused(() => store.create({ name: 'Stefan' }, room)),
    refused(() => store.create({ name: '   ' }, room)),
    refused(() => store.create({ name: 'x'.repeat(MAX_NAME + 1) }, room)),
    refused(() => store.update(stefan.id, { name: 'ana pop' })),
  ];
  const recased = store.update(stefan.id, { name: 'ȘTEFAN' }); // its own name in other letters: allowed
  t.check('UNIT-PROF-02', 'names: spaces tidied, unique ignoring letter case, diacritics and spaces (ana pop, ANA POP, Ană Pop, a tab, Stefan for Ștefan refused); an empty or too long name refused; renaming to another\'s name refused, to its own in other letters allowed',
    ana.name === 'Ana Pop' && clashes.every((c) => c === 'name-taken') && others.join() === 'name-taken,name-empty,name-too-long,name-taken' && recased.name === 'ȘTEFAN'
      && nameKey('Ștefan  ') === nameKey('stefan') && cleanName('a\u0007b') === 'a b' && store.list().length === 2,
    `clashes ${clashes.join(', ')}; others ${others.join(', ')}; renamed to ${recased.name}`);

  // UNIT-PROF-03: create, change and delete are written at once and read back by a new store.
  const made = store.list().find((p) => p.id === ana.id);
  const changed = store.update(ana.id, { tuning: { vadThreshold: 0.33, maxSegmentSec: 99 } });
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  const reread = new ProfileStore(file, room, opts);
  const both = JSON.stringify(store.list());
  const gone = store.remove(stefan.id);
  const after = new ProfileStore(file, room, opts).list();
  const missing = [refused(() => store.update('nope', { name: 'x' })), refused(() => store.remove('nope'))];
  t.check('UNIT-PROF-03', 'a profile starts from the room\'s settings with the values given; a change keeps the rest of its settings and its id, and moves `updated`; each change is in profiles.json at once and a new store reads the same; delete removes it; an unknown id is refused',
    made?.tuning.silenceMs === 1100 && made?.tuning.vadThreshold === room.vadThreshold && changed.tuning.silenceMs === 1100 && changed.tuning.vadThreshold === 0.35 && changed.tuning.maxSegmentSec === TUNING.maxSegmentSec.max
      && changed.id === ana.id && changed.created === ana.created && changed.updated > ana.updated
      && saved.version === 1 && saved.profiles.length === 2 && JSON.stringify(reread.list()) === both
      && gone.id === stefan.id && after.length === 1 && after[0].id === ana.id && missing.join() === 'not-found,not-found',
    `${JSON.stringify(changed.tuning)}; file ${saved.profiles.map((p) => p.name).join(', ')}; after delete ${after.map((p) => p.name).join(', ')}`);

  // UNIT-PROF-04: a file edited by hand, an unreadable one, one that cannot be written, and the limit.
  const hand = path.join(dir, 'hand.json');
  fs.writeFileSync(hand, JSON.stringify({ version: 1, profiles: [
    { id: 'a', name: 'Maria', tuning: { vadThreshold: 7, silenceMs: 900 } },
    { id: 'b', name: 'maria ' }, // the same name: left out
    { name: 'No id' },
    { id: 'c', name: '' },
    { id: 'a', name: 'Same id' },
    { id: 'd', name: 'Ion', tuning: 'none' },
  ] }));
  const handStore = new ProfileStore(hand, room, opts);
  const loaded = handStore.list();
  const broken = path.join(dir, 'broken.json');
  fs.writeFileSync(broken, '{ not json');
  const brokenStore = new ProfileStore(broken, room, opts);
  const why = brokenStore.loadError;
  brokenStore.create({ name: 'Nou' }, room); // the first change keeps the unreadable file beside the new one
  const keptBroken = fs.readFileSync(`${broken}.unreadable`, 'utf8') === '{ not json' && JSON.parse(fs.readFileSync(broken, 'utf8')).profiles.length === 1;
  const blocked = new ProfileStore(path.join(dir, 'dir-in-the-way'), room, opts);
  fs.mkdirSync(path.join(dir, 'dir-in-the-way')); // the file's name is taken by a folder: writing it fails
  const notSaved = refused(() => blocked.create({ name: 'Ana' }, room));
  const full = new ProfileStore(path.join(dir, 'full.json'), room, opts);
  for (let i = 0; i < MAX_PROFILES; i++) full.create({ name: `P${i}` }, room);
  const tooMany = refused(() => full.create({ name: 'one more' }, room));
  t.check('UNIT-PROF-04', 'a hand-edited file: entries without an id or a name, or repeating a name or an id, are left out, values brought in range; an unreadable file is no profiles and says why, and the first change keeps a copy of it; a write that fails is refused and changes nothing; at most 100 profiles',
    loaded.map((p) => p.name).join() === 'Maria,Ion' && loaded[0].tuning.vadThreshold === TUNING.vadThreshold.max && loaded[0].tuning.silenceMs === 900 && loaded[1].tuning.silenceMs === room.silenceMs
      && Boolean(why) && keptBroken && brokenStore.loadError === null && notSaved === 'not-saved' && blocked.list().length === 0
      && tooMany === 'too-many' && full.list().length === MAX_PROFILES && !fs.readdirSync(dir).some((f) => f.endsWith('.tmp')),
    `loaded ${loaded.map((p) => p.name).join(', ')}; unreadable: ${why}, ${keptBroken ? 'kept as .unreadable at the first change' : 'not kept'}; write blocked: ${notSaved}; 101st: ${tooMany}`);

  // UNIT-PROF-05: a profile's model. Only a model this computer can run (isModel) is taken; null is the room's. A file
  // naming a model this computer cannot run (copied from a Mac) keeps it: the server uses the room's model for it.
  const here = new Set(['orukeet', 'parakeet-ultra']);
  const mfile = path.join(dir, 'models.json');
  const withModels = new ProfileStore(mfile, room, { ...opts, isModel: (id) => here.has(id) });
  const plain = withModels.create({ name: 'Fără model' }, room);
  const own = withModels.create({ name: 'Cu model', model: 'orukeet' }, room);
  const unknown = refused(() => withModels.create({ name: 'Necunoscut', model: 'no-such-model' }, room));
  const notText = refused(() => withModels.update(own.id, { model: 42 }));
  const kept = withModels.update(own.id, { name: 'Cu model, redenumit' }).model; // a rename keeps the model
  const back = withModels.update(own.id, { model: null }).model;
  withModels.update(plain.id, { model: 'parakeet-ultra' });
  const onDisk = JSON.parse(fs.readFileSync(mfile, 'utf8')).profiles;
  onDisk[0].model = 'apple-dictation'; // a model only a Mac has
  fs.writeFileSync(mfile, JSON.stringify({ version: 1, profiles: onDisk }));
  const rereadModels = new ProfileStore(mfile, room, { ...opts, isModel: (id) => here.has(id) }).list();
  t.check('UNIT-PROF-05', 'a profile\'s model: none means the room\'s (null); a model this computer can run is kept through a rename; one it cannot is refused, so is a model that is not text; null goes back to the room\'s; a file naming a model this computer cannot run keeps it',
    plain.model === null && own.model === 'orukeet' && unknown === 'model-unknown' && notText === 'model-unknown' && kept === 'orukeet' && back === null
      && rereadModels.map((p) => p.model).join() === 'apple-dictation,' && withModels.list().length === 2,
    `none ${plain.model}; own ${own.model}; unknown ${unknown}; 42 ${notText}; after a rename ${kept}; set to the room's ${back}; reread ${rereadModels.map((p) => p.model ?? 'null').join(', ')}`);

  // UNIT-PROF-06: a profile made by a calibration remembers it (POST /calibrate/profile), never anything but these numbers.
  const cfile = path.join(dir, 'calibrated.json');
  const cstore = new ProfileStore(cfile, room, opts);
  const measured = { at: '2026-12-20T10:00:00.000Z', mic: 1, noiseDb: -61.234, speechAboveNoiseDb: 27.46, verdict: 'own', model: 'canary-1b-v2', audio: [1, 2, 3] };
  const calibrated = cstore.create({ name: 'Ana', tuning: { silenceMs: 1100 }, calibration: measured }, room);
  const byHand = cstore.create({ name: 'Bogdan' }, room);
  const copy = cstore.list()[0];
  (copy.calibration as { noiseDb: number }).noiseDb = 0; // a copy: the store keeps its own
  const renamed = cstore.update(calibrated.id, { name: 'Ana Pop', tuning: { vadThreshold: 0.4 } });
  const handEdited = JSON.parse(fs.readFileSync(cfile, 'utf8'));
  handEdited.profiles.push(
    { id: 'x1', name: 'Bad verdict', tuning: {}, calibration: { ...measured, verdict: 'maybe' } },
    { id: 'x2', name: 'Bad date', tuning: {}, calibration: { ...measured, at: 'yesterday' } },
    { id: 'x3', name: 'Bad mic', tuning: {}, calibration: { ...measured, mic: 99, noiseDb: -50, model: 7 } },
    { id: 'x4', name: 'Other time', tuning: {}, calibration: { ...measured, at: `Sun, 20 Dec 2026 10:00:00 GMT${' '.repeat(4000)}` } },
  );
  fs.writeFileSync(cfile, JSON.stringify(handEdited));
  const creread = new ProfileStore(cfile, room, opts).list();
  const cal = (name: string) => creread.find((p) => p.name === name)?.calibration;
  t.check('UNIT-PROF-06', 'a profile made by a calibration keeps when, on which mic, the mic\'s noise and the voice above it (to 0.1 dB), the verdict and the model, and nothing else it was given (no audio); one made by hand has none; list() gives a copy; a rename or new settings keep it; read back from the file the same, and a hand-edited one that is not whole (a verdict, a date) is dropped while its profile stays, a mic out of range read as none, a time written another way (4 KB long) kept as its ISO time',
    JSON.stringify(calibrated.calibration) === JSON.stringify({ at: measured.at, mic: 1, noiseDb: -61.2, speechAboveNoiseDb: 27.5, verdict: 'own', model: 'canary-1b-v2' }) && calibrated.tuning.silenceMs === 1100
      && byHand.calibration === undefined && cstore.get(calibrated.id)?.calibration?.noiseDb === -61.2 && renamed.calibration?.at === measured.at
      && cal('Ana Pop')?.noiseDb === -61.2 && cal('Bad verdict') === undefined && cal('Bad date') === undefined && creread.some((p) => p.name === 'Bad verdict')
      && cal('Bad mic')?.mic === null && cal('Bad mic')?.model === null && cal('Bad mic')?.noiseDb === -50 && !('calibration' in (creread.find((p) => p.name === 'Bogdan') as object))
      && cal('Other time')?.at === measured.at,
    `made: ${JSON.stringify(calibrated.calibration)}; by hand ${JSON.stringify(byHand.calibration)}; after a rename ${renamed.calibration?.at}; reread: ${creread.map((p) => `${p.name} ${p.calibration ? `${p.calibration.verdict}/${p.calibration.mic}` : '–'}`).join(', ')}`);
  fs.rmSync(dir, { recursive: true, force: true });
}

// ---------- how many mics (MAX_MICS) ----------
// The page has four mic colours and room for four rows, so four is the default and the most; lib/config.ts reads the
// variable when it loads, so each value gets a process of its own (and no .env.local: ENV_FILE names a file that is not there).
{
  const limit = (value?: string) => {
    const env: NodeJS.ProcessEnv = { ...process.env, ENV_FILE: path.join(os.tmpdir(), 'no-such-env-file') };
    delete env.MAX_MICS;
    if (value !== undefined) env.MAX_MICS = value;
    return execFileSync(process.execPath, ['--input-type=module', '-e', "import { config } from './lib/config.ts'; console.log(config.maxMics);"], { cwd: ROOT, env, encoding: 'utf8' }).trim();
  };
  const limits = [undefined, '', '1', '2', '3', '4', '9', '0', '-2', '2.7', 'many'].map((v) => `${v === undefined ? 'unset' : JSON.stringify(v)} → ${limit(v)}`);
  t.check('UNIT-MICS-01', 'MAX_MICS: four mics unless it says fewer (unset, empty or not a number: 4), never more than 4 nor fewer than 1, a fraction rounded down',
    limits.join(', ') === 'unset → 4, "" → 4, "1" → 1, "2" → 2, "3" → 3, "4" → 4, "9" → 4, "0" → 1, "-2" → 1, "2.7" → 2, "many" → 4', limits.join(', '));
}

// ---------- model list ----------
// The ranking (#28): every model has a tier for the menu's two groups and a one-line reason; the recommended ones are
// the measured best (benchmarks/runs/2026-11-02_20-09_mac-m5; TranscribePsy2 in 2026-12-23_16-55_mac-m5), and the
// catalogue is in ranking order.
{
  const tiers = MODELS.map((m) => m.tier);
  const recommended = MODELS.filter((m) => m.tier === 'recommended').map((m) => m.id);
  const longReason = MODELS.filter((m) => !m.reason || m.reason.length > 70 || /\n/.test(m.reason));
  t.check('UNIT-MODEL-02', 'every model has a tier (recommended/other) and a one-line reason of at most 70 characters; Canary and TranscribePsy2 are the recommended ones, listed first; the cloud model is never recommended',
    tiers.every((x) => ['recommended', 'other'].includes(x)) && !longReason.length && JSON.stringify(recommended) === '["canary-1b-v2","transcribepsy2-0.6b"]'
      && MODELS.slice(0, recommended.length).every((m) => m.tier === 'recommended') && (MODELS.find((m) => m.cloud) as Model).tier === 'other',
    `recommended ${recommended.join(', ')}; ${longReason.length ? `reasons too long: ${longReason.map((m) => m.id).join(', ')}` : 'every reason fits'}`);
}
// python/nemo_server.py refuses a decoder it does not know, but only once someone picks the model.
const nemoServer = fs.readFileSync(path.join(ROOT, 'python', 'nemo_server.py'), 'utf8');
const nemoDecoders = (nemoServer.match(/"--decoder", choices=\[([^\]]*)\]/) as RegExpMatchArray)[1].match(/[\w-]+/g) as string[]; // the server has the option
const nemoLang = /add_argument\("--lang"/.test(nemoServer);
const nemoModels = MODELS.filter((m) => m.engine === 'python-nemo');
const badNemo = nemoModels.filter(({ nemo, files }) => !nemoDecoders.includes(nemo.decoder)
  || (nemo.decoder === 'ctc-lm') !== Boolean(nemo.lm)
  || (nemo.lang !== undefined && (!nemoLang || !/^[a-z]{2}$/.test(nemo.lang)))
  || ![nemo.model, nemo.lm].filter(Boolean).every((f) => files.some((x) => x.file === f)));
t.check('UNIT-MODEL-01', 'every NeMo model uses a decoder nemo_server.py accepts, a language only where the server takes --lang, and downloads the files it loads', nemoModels.length > 0 && !badNemo.length,
  `decoders ${nemoDecoders.join('/')}, --lang ${nemoLang ? 'yes' : 'no'}; ${nemoModels.map((m) => `${m.id}: ${m.nemo.decoder}${m.nemo.lang ? ` ${m.nemo.lang}` : ''}`).join(', ')}${badNemo.length ? `; wrong: ${badNemo.map((m) => m.id).join(', ')}` : ''}`);

// The two models #60 kept (benchmarks/runs/2026-11-08_17-28_mac-m5), as the issue asks for them: Nemotron unified told
// it hears Romanian, Parakeet Redux in the fp32 sherpa-onnx export (the int8 one is much less accurate); both in Other.
{
  const [nemotron, redux] = ['nemotron-unified-0.6b', 'parakeet-redux'].map(findModel);
  const cmd = (m: Model | undefined) => (m?.engine === 'python-nemo'
    ? new PythonNemoEngine({ id: m.id, modelDir: 'd', nemo: m.nemo, threads: 4 }).command(1).args : []);
  const langArg = (args: string[]) => (args.includes('--lang') ? args[args.indexOf('--lang') + 1] : null);
  const reduxFiles = redux?.engine === 'sherpa-onnx' ? redux.files.map((f) => f.file) : [];
  const reduxOk = redux?.engine === 'sherpa-onnx' && redux.sherpa.modelType === 'nemo_transducer'
    && [redux.sherpa.encoder, redux.sherpa.decoder, redux.sherpa.joiner, redux.sherpa.tokens, 'encoder.weights'].every((f) => reduxFiles.includes(f))
    && !reduxFiles.some((f) => /int8/.test(f)) && redux.files.every((f) => f.url.endsWith(`/${f.file}`));
  const ids = MODELS.map((m) => m.id);
  t.check('UNIT-MODEL-03', 'the #60 models: Nemotron unified on NeMo (RNNT) started with --lang ro (Jackrabbit without it), Parakeet Redux on sherpa-onnx with every fp32 file it loads (no int8); both in Other; ids unique',
    nemotron?.engine === 'python-nemo' && nemotron.nemo.decoder === 'rnnt' && langArg(cmd(nemotron)) === 'ro' && langArg(cmd(findModel('jackrabbit-110m-ro'))) === null
      && reduxOk && [nemotron, redux].every((m) => m?.tier === 'other') && new Set(ids).size === ids.length,
    `Nemotron ${nemotron?.engine} --lang ${langArg(cmd(nemotron))}; Redux ${redux?.engine}: ${reduxFiles.join(', ')}; tiers ${[nemotron, redux].map((m) => m?.tier).join('/')}`);
}

// Qwen3-ASR 0.6B and 1.7B: Q8_0 GGUFs from handy-computer on transcribe.cpp, in Other where the benchmark suite placed
// them (2026-12-18: the highest WER of the local models, so after all of them, before the cloud model), offered in the desktop app.
// A stand-in that lists Romanian and takes a context prompt, as Qwen3-ASR does: the engine tells it 'ro', and the
// transcriber gives it no previous text (noPrompt), while a model without noPrompt on the same engine gets it.
{
  const qwen = ['qwen3-asr-1.7b', 'qwen3-asr-0.6b'].map(findModel);
  const ids = MODELS.map((m) => m.id);
  const at = (id: string) => ids.indexOf(id);
  const lastMeasured = Math.max(...MODELS.filter((m) => !m.cloud && !m.id.startsWith('qwen3-asr-')).map((m) => at(m.id)));
  const cloudAt = at((MODELS.find((m) => m.cloud) as Model).id);
  const entryOk = (m: Model | undefined, size: string) => m?.engine === 'transcribe.cpp' && m.tier === 'other' && m.noPrompt === true && !m.python
    && m.size === size && /^Qwen3-ASR-(0\.6|1\.7)B-Q8_0\.gguf$/.test(m.file)
    && m.url === `https://huggingface.co/handy-computer/${m.file.replace('-Q8_0.gguf', '-gguf')}/resolve/main/${m.file}`
    && isAvailable(m, { python: false });
  const [big, small] = qwen;
  const calls: { language?: string; prompt?: string }[] = [];
  const standIn = {
    backend: 'Metal', device: { deviceType: 'gpu', name: 'Metal' }, capabilities: { languages: ['en', 'ro', 'zh'] },
    supports: (f: string) => f === 'context_prompt', dispose() {},
    transcribe: async (_: Float32Array, options: { language?: string; prompt?: string }) => (calls.push(options), { text: 'Bună ziua.' }),
  };
  const engine = new TranscribeCppEngine({ modelPath: 'Qwen3-ASR-1.7B-Q8_0.gguf', language: 'ro', load: async () => standIn });
  await engine.load();
  // Through the transcriber, as the session sends a sentence: once with a Qwen3-ASR model loaded, with a prompt made
  // for another model (a sentence sent again after its model went away), then with a model that takes the prompt.
  const transcriber = new Transcriber(config);
  Object.assign(transcriber, { engine, loaded: big, model: big, state: 'ready' });
  const qwenPrompt = transcriber.supportsPrompt;
  await transcriber.transcribe(new Float32Array(SR), { prompt: 'textul de dinainte' });
  const { noPrompt: _, ...withPrompt } = big as Model;
  const other = { ...withPrompt, id: 'stand-in-with-prompt' } as Model;
  Object.assign(transcriber, { loaded: other, model: other });
  const otherPrompt = transcriber.supportsPrompt;
  await transcriber.transcribe(new Float32Array(SR), { prompt: 'textul de dinainte' });
  Object.assign(transcriber, { engine: null, loaded: null, model: null, state: 'idle' });
  t.check('UNIT-MODEL-05', 'Qwen3-ASR 1.7B and 0.6B: Q8_0 GGUFs from handy-computer on transcribe.cpp, in Other after the measured local models (1.7B first) and before the cloud one, offered in the desktop app; told Romanian, and given no previous text although the engine could take it, not even in a sentence whose prompt was made for another model',
    entryOk(big, '2.2 GB') && entryOk(small, '850 MB') && at('qwen3-asr-1.7b') > lastMeasured && at('qwen3-asr-0.6b') === at('qwen3-asr-1.7b') + 1 && at('qwen3-asr-0.6b') < cloudAt
      && engine.hint === 'ro' && engine.supportsPrompt && !qwenPrompt && otherPrompt && calls.length === 2 && calls.every((o) => o.language === 'ro')
      && !('prompt' in (calls[0] ?? {})) && calls[1]?.prompt === 'textul de dinainte',
    `${qwen.map((m) => `${m?.id}: ${m?.engine} ${m?.file} ${m?.tier}`).join('; ')}; at ${at('qwen3-asr-1.7b')}/${at('qwen3-asr-0.6b')} (last measured ${lastMeasured}, cloud ${cloudAt}); hint ${engine.hint}; prompt: engine ${engine.supportsPrompt}, Qwen ${qwenPrompt}, without noPrompt ${otherPrompt}; sent ${JSON.stringify(calls)}`);
}

// A model made of several files counts as installed only with all of them (§14.5 #31): on the Mac the folders of two
// NeMo models were empty, the page offered both as ready and the server could not start them. Downloading such a model
// again fetches only what its folder lacks. The install runs in a process of its own, whose models folder is this
// test's (lib/config.ts reads MODELS_DIR when it loads), from a local stand-in for Hugging Face.
{
  const redux = findModel('parakeet-redux') as Model;
  const canary = findModel('canary-1b-v2') as Model;
  const root = scratch('model-files');
  const reduxDir = path.join(root, 'models', 'parakeet-redux');
  fs.mkdirSync(reduxDir, { recursive: true });
  const emptyFolder = missingFiles(redux, reduxDir).length;
  redux.files?.forEach((f, i) => fs.writeFileSync(path.join(reduxDir, f.file), i === 1 ? '' : 'x')); // one left empty
  const oneEmpty = missingFiles(redux, reduxDir);
  fs.writeFileSync(path.join(reduxDir, redux.files?.[1]?.file as string), 'x');
  const whole = missingFiles(redux, reduxDir).length;
  fs.rmSync(reduxDir, { recursive: true, force: true });
  fs.mkdirSync(reduxDir); // emptied again: what the Mac had, for the other process

  const fakeDir = path.join(root, 'models', 'fake-folder');
  fs.mkdirSync(fakeDir);
  fs.writeFileSync(path.join(fakeDir, 'a.onnx'), 'kept');
  fs.writeFileSync(path.join(fakeDir, 'b.onnx'), ''); // cut short
  const asked: string[] = [];
  const hub = http.createServer((req, res) => {
    asked.push(String(req.url));
    res.end(`got ${String(req.url).slice(1)}`);
  });
  await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve));
  const env: NodeJS.ProcessEnv = { ...process.env, MODELS_DIR: path.join(root, 'models'), ENV_FILE: path.join(root, 'no-env-file'),
    FAKE_BASE: `http://127.0.0.1:${(hub.address() as net.AddressInfo).port}/` };
  delete env.BUNDLED_MODELS_DIR;
  const script = `
    import { findModel, installModel, isInstalled } from './lib/models.ts';
    const fake = { id: 'fake-folder', label: 'Fake', tier: 'other', reason: '', engine: 'sherpa-onnx', size: '', notes: '', dir: 'fake-folder',
      files: ['a.onnx', 'b.onnx', 'tokens.txt'].map((file) => ({ file, mb: 1, url: process.env.FAKE_BASE + file })),
      sherpa: { encoder: 'a.onnx', decoder: 'b.onnx', joiner: 'b.onnx', tokens: 'tokens.txt', modelType: 'nemo_transducer' } };
    const out = { emptyRedux: isInstalled(findModel('parakeet-redux')), before: isInstalled(fake) };
    await installModel(fake);
    out.after = isInstalled(fake);
    console.log(JSON.stringify(out));`;
  const ran = await new Promise<{ out: any; err: string }>((resolve) => execFile(process.execPath, ['--input-type=module', '-e', script], { cwd: ROOT, env, encoding: 'utf8' },
    (err, stdout) => resolve({ out: err ? null : JSON.parse(stdout.trim().split('\n').at(-1) as string), err: err ? String(err.message).split('\n')[0] : '' })));
  await new Promise((resolve) => hub.close(resolve));
  const read = (file: string) => fs.readFileSync(path.join(fakeDir, file), 'utf8');
  const filesNow = fs.readdirSync(fakeDir).sort().join(',');
  const left = fs.readdirSync(path.join(root, 'models')).filter((name) => name.startsWith('.download-'));
  const contents = filesNow === 'a.onnx,b.onnx,tokens.txt' ? [read('a.onnx'), read('b.onnx'), read('tokens.txt')].join('|') : '';
  fs.rmSync(root, { recursive: true, force: true });
  t.check('UNIT-MODEL-06', 'a model made of several files is installed only when its folder has every one of them, none empty (an empty folder is not); downloading it again fetches only the files it lacks, keeps the rest, and leaves no download folder behind',
    emptyFolder === (redux.files?.length ?? 0) && emptyFolder > 0 && oneEmpty.join() === redux.files?.[1]?.file && whole === 0 && !missingFiles(canary).length
      && ran.out?.emptyRedux === false && ran.out.before === false && ran.out.after === true
      && asked.join() === '/b.onnx,/tokens.txt' && contents === 'kept|got b.onnx|got tokens.txt' && !left.length,
    `empty folder: ${emptyFolder} of ${redux.files?.length} missing; one empty: ${oneEmpty.join(', ') || 'none'}; whole: ${whole} missing; ${ran.err || `an empty Parakeet Redux folder installed: ${ran.out?.emptyRedux}; before ${ran.out?.before}, after ${ran.out?.after}`}; downloaded ${asked.join(', ') || 'nothing'}; files ${filesNow}${left.length ? `; left ${left.join(', ')}` : ''}`);
}

// ---------- a NeMo Parakeet checkpoint converted in the app (lib/convert-parakeet.ts, #113) ----------
// TranscribePsy2 0.6B's makers publish no GGUF transcribe.cpp reads, so the app downloads its .nemo and converts it.
// test/fixtures/tiny-parakeet.nemo is a checkpoint in TranscribePsy2's layout shrunk to 2 layers of 32
// (test/fixtures/make-tiny-parakeet.py); TINY_GGUF_SHA256 is that of the GGUF transcribe.cpp 0.4.1's own converter
// (scripts/convert-parakeet.py) and quantizer (`transcribe-quantize --quant Q8_0`) make from it with TINY_SPEC's names.
const TINY_NEMO = path.join(ROOT, 'test', 'fixtures', 'tiny-parakeet.nemo');
const TINY_GGUF_SHA256 = 'faa6799af706d4714d162b693f83117c606a7e22c16ae57a9fe0643701ec8374';
const TINY_SPEC: ParakeetConvert = {
  url: '', sha256: '', mb: 0.3, repo: 'test/tiny-parakeet', name: 'Tiny Parakeet (test)', variant: 'tdt-tiny-test', version: 'v0',
  sizeLabel: '1M', author: 'Test', organization: 'test', license: 'apache-2.0', licenseName: 'Apache License 2.0',
  licenseLink: 'https://www.apache.org/licenses/LICENSE-2.0', languages: PARAKEET_V3_LANGUAGES,
};
const sha256Of = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
{
  const psy2 = findModel('transcribepsy2-0.6b');
  const ids = MODELS.map((m) => m.id);
  const spec = psy2?.parakeet;
  t.check('UNIT-MODEL-07', 'TranscribePsy2 0.6B: on transcribe.cpp, the recommended second after Canary, offered in the desktop app; Parakeet Ultra, which it beat on accuracy, noise and live-text erasure, in Other between Whisper large-v3 and Orukeet (by its WER); its .nemo at a fixed revision with its SHA-256, converted locally (no url), Apache-2.0, the 25 languages of Parakeet v3 with Romanian',
    psy2?.engine === 'transcribe.cpp' && psy2.tier === 'recommended' && !psy2.url && !psy2.python && psy2.file === 'transcribepsy2-0.6b-Q8_0.gguf'
      && Boolean(psy2.downloadSize) && isAvailable(psy2, { python: false })
      && ids.indexOf('transcribepsy2-0.6b') === 1 && findModel('parakeet-ultra')?.tier === 'other'
      && ids.indexOf('parakeet-ultra') === ids.indexOf('whisper-large-v3') + 1 && ids.indexOf('orukeet') === ids.indexOf('parakeet-ultra') + 1
      && /^https:\/\/huggingface\.co\/qvac\/TranscribePsy2-0\.6B\/resolve\/[0-9a-f]{40}\/TranscribePsy2-0\.6B\.nemo$/.test(spec?.url ?? '')
      && /^[0-9a-f]{64}$/.test(spec?.sha256 ?? '') && spec?.repo === 'qvac/TranscribePsy2-0.6B' && spec.license === 'apache-2.0'
      && spec.languages.length === 25 && spec.languages.includes('ro'),
    `${psy2?.engine} ${psy2?.tier} ${psy2?.file}, at ${ids.indexOf('transcribepsy2-0.6b')}; Parakeet Ultra ${findModel('parakeet-ultra')?.tier} at ${ids.indexOf('parakeet-ultra')} (Whisper large-v3 ${ids.indexOf('whisper-large-v3')}, Orukeet ${ids.indexOf('orukeet')}); ${spec?.url}; ${spec?.license}, ${spec?.languages.length} languages`);

  // The conversion against transcribe.cpp's own, and its rounding: half floats as ggml writes them (round to nearest
  // even, overflow to infinity, subnormals), and a Q8_0 block of 32 values, then an all-zero one (scale 0).
  const root = scratch('convert-parakeet');
  const out = path.join(root, 'tiny.gguf');
  const progress: number[] = [];
  const err = await convertNemoParakeet({ nemo: TINY_NEMO, out, spec: TINY_SPEC, onProgress: (f) => progress.push(f) }).then(() => '', (e) => e.message);
  const sha = err ? '' : sha256Of(out);
  const halves = [1, -2, 65504, 65519, 65520, 1e9, 6e-8, 1e-8, 1 + 2 ** -11, 1 + 3 * 2 ** -11, -0, 0.1, NaN].map((v) => toHalf(Math.fround(v)).toString(16)).join();
  const q = quantizeQ8_0(Float32Array.from({ length: 64 }, (_, i) => (i < 32 ? (i - 13) * 0.37 : 0)));
  const qHex = Buffer.from(q.buffer, q.byteOffset, q.byteLength).toString('hex');
  t.check('UNIT-CONVERT-01', "a .nemo in TranscribePsy2's layout converts into the same GGUF, byte for byte, as transcribe.cpp's own converter and Q8_0 quantizer make; half floats and Q8_0 blocks round as ggml's do",
    !err && sha === TINY_GGUF_SHA256 && progress.at(-1) === 1 && progress.every((f, i) => !i || f >= (progress[i - 1] as number))
      && halves === '3c00,c000,7bff,7bff,7c00,7c00,1,0,3c00,3c02,8000,2e66,7e00'
      && qHex === `b62a${'a4abb2b9c1c8cfd6dde4ebf2f900070e151c232a31383f474e555c636a71787f'}${'0'.repeat(68)}`,
    `${err || `SHA-256 ${sha.slice(0, 12)}… (transcribe.cpp's ${TINY_GGUF_SHA256.slice(0, 12)}…)`}; ${progress.length} progress steps, last ${progress.at(-1)}; halves ${halves}; Q8_0 ${qHex.slice(0, 16)}…`);

  // Checkpoints it must refuse instead of converting wrongly: another layout (the config edited in place, same length),
  // a download cut short, a compressed .nemo. The message says which.
  const fixture = fs.readFileSync(TINY_NEMO);
  const variant = (name: string, bytes: Buffer) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, bytes);
    return file;
  };
  const patched = (from: string, to: string) => {
    const b = Buffer.from(fixture);
    const at = b.indexOf(from);
    if (at < 0 || b.indexOf(from, at + 1) >= 0 || from.length !== to.length) throw new Error(`the fixture's config has no one ${from}`);
    b.write(to, at);
    return b;
  };
  const refusals: [string, string, RegExp][] = [
    ['layer-norm', variant('layer-norm.nemo', patched('conv_norm_type: batch_norm', 'conv_norm_type: layer_norm')), /conv norm other than BatchNorm/],
    ['streaming', variant('streaming.nemo', patched('att_context_style: regular', 'att_context_style: chunked')), /local or streaming attention/],
    ['ctc', variant('ctc.nemo', patched('model_type: tdt', 'model_type: ctc')), /not a TDT model/],
    ['layers', variant('layers.nemo', patched('\n  n_layers: 2', '\n  n_layers: 3')), /layer count does not match/],
    ['cut short', variant('cut.nemo', fixture.subarray(0, fixture.length - 100_000)), /ends early: the download is incomplete/],
    ['gzip', variant('gzip.nemo', zlib.gzipSync(fixture)), /compressed \.nemo/],
  ];
  const refused = await Promise.all(refusals.map(async ([what, file, expected]) => {
    const message = await convertNemoParakeet({ nemo: file, out: path.join(root, `${what}.gguf`), spec: TINY_SPEC }).then(() => 'converted', (e) => e.message);
    return { what, message, ok: expected.test(message) };
  }));
  fs.rmSync(root, { recursive: true, force: true });
  t.check('UNIT-CONVERT-03', 'a checkpoint of another layout (LayerNorm conv, streaming attention, CTC, a layer count its weights do not have), one cut short and a compressed one are refused, each with its reason',
    refused.every((r) => r.ok), refused.map((r) => `${r.what}: ${r.message}`).join('; '));
}

// The install, in a process of its own whose models folder is this test's, from a local stand-in for Hugging Face: the
// first download is not the expected file (a byte range zeroed), the second is. Then the app's engine loads the result.
{
  const root = scratch('install-parakeet');
  const fixture = fs.readFileSync(TINY_NEMO);
  const asked: string[] = [];
  const hub = http.createServer((req, res) => {
    asked.push(String(req.url));
    const body = asked.length === 1 ? Buffer.from(fixture).fill(0, 4096, 8192) : fixture;
    res.setHeader('content-length', body.length);
    res.end(body);
  });
  await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve));
  const spec = { ...TINY_SPEC, url: `http://127.0.0.1:${(hub.address() as net.AddressInfo).port}/tiny-parakeet.nemo`, sha256: sha256Of(TINY_NEMO) };
  const env: NodeJS.ProcessEnv = { ...process.env, MODELS_DIR: path.join(root, 'models'), ENV_FILE: path.join(root, 'no-env-file'), TINY_SPEC: JSON.stringify(spec) };
  delete env.BUNDLED_MODELS_DIR;
  const script = `
    import fs from 'node:fs';
    import { installModel, isInstalled, modelPath } from './lib/models.ts';
    import { TranscribeCppEngine } from './lib/engines/transcribe-cpp.ts';
    const tiny = { id: 'tiny-parakeet', label: 'Tiny', tier: 'other', reason: '', engine: 'transcribe.cpp', size: '', notes: '',
      file: 'tiny-parakeet-Q8_0.gguf', parakeet: JSON.parse(process.env.TINY_SPEC) };
    const list = () => fs.readdirSync(process.env.MODELS_DIR, { recursive: true }).map(String).sort();
    const out = { before: isInstalled(tiny) };
    out.first = await installModel(tiny).then(() => 'installed', (err) => err.message);
    out.afterFirst = list();
    const progress = [];
    await installModel(tiny, (f) => progress.push(f));
    out.after = isInstalled(tiny);
    out.afterSecond = list();
    out.progress = [progress.length, progress.at(-1), progress.every((f, i) => !i || f >= progress[i - 1])];
    const engine = new TranscribeCppEngine({ modelPath: modelPath(tiny), language: 'ro' });
    await engine.load();
    out.device = engine.device;
    out.hint = engine.hint;
    const sine = Float32Array.from({ length: 32000 }, (_, i) => 0.1 * Math.sin(i / 10));
    out.text = typeof (await engine.transcribe(sine)).text;
    await engine.unload();
    console.log(JSON.stringify(out));`;
  const ran = await new Promise<{ out: any; err: string }>((resolve) => execFile(process.execPath, ['--input-type=module', '-e', script], { cwd: ROOT, env, encoding: 'utf8' },
    (err, stdout) => resolve({ out: err ? null : JSON.parse(stdout.trim().split('\n').at(-1) as string), err: err ? String(err.message).split('\n')[0] : '' })));
  await new Promise((resolve) => hub.close(resolve));
  const result = path.join(root, 'models', 'tiny-parakeet-Q8_0.gguf');
  const resultSha = fs.existsSync(result) ? sha256Of(result) : 'none';
  fs.rmSync(root, { recursive: true, force: true });
  const o = ran.out;
  t.check('UNIT-MODEL-08', "a converted model's install: a download that is not the expected file (its SHA-256) is deleted with a message, leaving nothing in the models folder; the next one converts, leaves only the GGUF (no .nemo, no part file, no .sources) and reports its progress up to 1",
    o?.before === false && /not the expected file/.test(o.first) && !o.afterFirst.length
      && o.after === true && o.afterSecond.join() === 'tiny-parakeet-Q8_0.gguf' && o.progress[1] === 1 && o.progress[2] === true
      && asked.join() === '/tiny-parakeet.nemo,/tiny-parakeet.nemo' && resultSha === TINY_GGUF_SHA256,
    ran.err || `first: ${o.first}; left ${o.afterFirst.join(', ') || 'nothing'}; then installed ${o.after}, left ${o.afterSecond.join(', ')}; ${o.progress[0]} progress steps to ${o.progress[1]}; downloaded ${asked.length}×; result ${resultSha.slice(0, 12)}…`);
  t.check('UNIT-CONVERT-02', "the app's transcribe.cpp engine loads the converted model, which lists Romanian (so it is told 'ro'), and transcribes with it",
    !ran.err && typeof o?.device === 'string' && o.hint === 'ro' && o.text === 'string',
    ran.err || `loaded on ${o?.device}; hint ${o?.hint}; text: ${o?.text}`);
}

// ---------- what the installers carry: plug and play (scripts/bundle.ts) ----------
{
  // The installed app reads the default model and the voice detector from its own resources; a model downloaded into
  // the models folder wins, and a model in neither is downloaded there (the installer's copy is read-only).
  const own = scratch('own-models');
  const shipped = scratch('shipped-models');
  for (const f of ['a.gguf', 'b.gguf']) fs.writeFileSync(path.join(shipped, f), 'x');
  fs.writeFileSync(path.join(own, 'b.gguf'), 'x');
  const found = { a: modelFile('a.gguf', own, shipped), b: modelFile('b.gguf', own, shipped), c: modelFile('c.gguf', own, shipped), none: modelFile('a.gguf', own, null) };
  t.check('UNIT-BUNDLE-01', "a model is read from the models folder, else from the installer's copy; one in neither goes to the models folder",
    found.a === path.join(shipped, 'a.gguf') && found.b === path.join(own, 'b.gguf') && found.c === path.join(own, 'c.gguf') && found.none === path.join(own, 'a.gguf'),
    Object.entries(found).map(([k, v]) => `${k}: ${v.startsWith(shipped) ? 'installer' : 'models folder'}`).join(', '));
  fs.rmSync(own, { recursive: true, force: true });
  fs.rmSync(shipped, { recursive: true, force: true });

  const files = bundledModelFiles();
  const canary = findModel('canary-1b-v2') as Model;
  let refused = '';
  try {
    bundledModelFiles('jackrabbit-110m-ro');
  } catch (err: any) {
    refused = err.message;
  }
  t.check('UNIT-BUNDLE-02', 'the installers carry the voice detector and the default model (Canary, one recommended file); a model that is not one file cannot be carried',
    config.defaultModel === 'canary-1b-v2' && canary.tier === 'recommended' && JSON.stringify(files.map((f) => f.file)) === JSON.stringify(['silero_vad.onnx', canary.file])
      && files.every((f) => f.url.startsWith('https://')) && /not one file/.test(refused),
    `${files.map((f) => f.file).join(', ')}; Jackrabbit: ${refused || 'accepted'}`);

  // A stand-in DLL: bytes, the version resource's key, then VS_FIXEDFILEINFO (signature, struct version, file version).
  const dll = (v: number[]) => {
    const info = Buffer.alloc(16);
    info.writeUInt32LE(0xfeef04bd, 0);
    info.writeUInt32LE(0x10000, 4);
    info.writeUInt32LE((v[0] as number) * 0x10000 + (v[1] as number), 8); // not <<: 35211 << 16 overflows an int32
    info.writeUInt32LE((v[2] as number) * 0x10000 + (v[3] as number), 12);
    return Buffer.concat([Buffer.from('MZ' + 'x'.repeat(300)), Buffer.from('VS_VERSION_INFO\0', 'utf16le'), Buffer.alloc(2), info, Buffer.alloc(40)]);
  };
  const root = scratch('vc-runtime');
  const folder = (name: string, versions: number[][]) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    versions.forEach((v, i) => fs.writeFileSync(path.join(dir, VC_RUNTIME_DLLS[i] as string), dll(v)));
    return dir;
  };
  const old = folder('old', [[14, 29, 30133, 0], [14, 29, 30133, 0], [14, 29, 30133, 0]]); // the 2021 runtime that crashes
  const good = folder('good', [[14, 44, 35211, 0], [14, 44, 35211, 0], [14, 44, 35211, 0]]);
  const partial = folder('partial', [[14, 50, 1, 0], [14, 50, 1, 0]]); // no vcruntime140_1.dll
  const mixed = folder('mixed', [[14, 50, 1, 0], [14, 38, 33135, 0], [14, 50, 1, 0]]); // counts as its oldest DLL
  const picked = pickRuntime([old, partial, mixed, good]);
  t.check('UNIT-BUNDLE-03', 'the Windows installer takes the newest complete Visual C++ runtime that is 14.40 or newer, and none when there is only an older one',
    fileVersion(dll([14, 44, 35211, 7]))?.join('.') === '14.44.35211.7' && fileVersion(Buffer.from('no version here')) === null
      && picked?.dir === good && picked.version.join('.') === '14.44.35211.0' && pickRuntime([old, mixed]) === null,
    `picked ${picked ? `${path.basename(picked.dir)} ${picked.version.join('.')}` : 'none'}`);
  fs.rmSync(root, { recursive: true, force: true });

  // The installers do not carry python/, so the NeMo models are never offered there, not even where uv is installed.
  const nemo = MODELS.filter((m) => m.python);
  t.check('UNIT-MODEL-04', 'without python/ (the installed app) no NeMo model is offered; the other local models are; this checkout has python/',
    nemo.length > 0 && nemo.every((m) => !isAvailable(m, { python: false })) && isAvailable(canary, { python: false }) && pythonShipped(),
    `${nemo.length} NeMo models hidden without python/; python/ here: ${pythonShipped()}`);
}

// ---------- the page's backlog while the server is unreachable (#11) ----------
{
  const b = createBacklog(3000) as { push(chunk: any): void, take(): { chunks: any[], dropped: number }, readonly dropped: number }; // numbers stand in for the 100 ms chunks: 5 minutes, as the page
  for (let i = 0; i < 4200; i++) b.push(i); // a 7-minute outage
  const kept = b.take();
  t.check('UNIT-NET-01', 'a 7-minute outage keeps the newest 5 minutes in order and counts the 2 minutes dropped',
    kept.chunks.length === 3000 && kept.chunks[0] === 1200 && kept.chunks.at(-1) === 4199 && kept.dropped === 1200,
    `${kept.chunks.length} kept from ${kept.chunks[0]}, ${kept.dropped} dropped`);
  const note = lostNote(kept);
  t.check('UNIT-NET-02', 'the page says how long the server was away and how much was not transcribed',
    note.includes('unreachable for 7 min') && note.includes('last 5 min') && note.includes('first 2 min of it were lost'), note);
  for (let i = 0; i < 50; i++) b.push(i);
  const short = b.take();
  t.check('UNIT-NET-03', 'a short outage after it keeps everything and says nothing (take() starts over)',
    short.chunks.length === 50 && short.dropped === 0 && lostNote(short) === '' && b.take().chunks.length === 0);
}

// ---------- the page's numbers for its devices (the server keeps each mic's noise level by them) ----------
{
  // A laptop's own mic behind System default, a USB mic and a headset, chosen as the page's picks have them: '' is
  // System default, anything else the id the pick was chosen with.
  const page = createDeviceNumbers();
  const first = [page.number('', 'builtin'), page.number('usb', 'builtin'), page.number('headset', 'builtin')];
  const again = [page.number('', 'builtin'), page.number('headset', 'builtin'), page.number('usb', 'builtin')];
  const byName = page.number('builtin', 'builtin'); // the device behind System default, chosen by its name
  const newDefault = page.number('', 'usb'); // the system's default input is the USB mic now
  const unseen = page.number('', 'dock'); // and then a device the page has not used
  // The first Start of a browser that has not allowed the mic yet: it names no device, so System default has a
  // number without one. After Start it names them; found by the review of the page's device numbers: Mic 1 then got
  // a new number, and the server took it for a new device and dropped its noise level.
  const fresh = createDeviceNumbers();
  const unnamed = fresh.number('', '');
  const named = [fresh.number('', 'builtin'), fresh.number('usb', 'builtin')];
  const namedByName = fresh.number('builtin', 'builtin');
  const later = fresh.number('', 'dock'); // another device behind System default afterwards is another device
  const stillUnnamed = createDeviceNumbers();
  const never = [stillUnnamed.number('', ''), stillUnnamed.number('', ''), stillUnnamed.number('usb', '')];
  t.check('UNIT-DEVICES-01', 'the page\'s number for each device: one per device, the same when it is chosen again or in another place; System default has the number of the device behind it, also when that one is chosen by name, and another one when the system\'s default input changes; the number given before the browser named the devices (the mic not allowed yet) stays with the device named after the first Start',
    new Set(first).size === 3 && String(again) === String([first[0], first[2], first[1]]) && byName === first[0] && newDefault === first[1] && !first.includes(unseen)
      && named[0] === unnamed && named[1] !== unnamed && namedByName === unnamed && later !== unnamed && later !== named[1]
      && never[0] === never[1] && never[2] !== never[0],
    `default, USB, headset: ${first.join(', ')}; again in another order: ${again.join(', ')}; the default's device by name: ${byName}; default now the USB mic: ${newDefault}, then an unseen device: ${unseen}; `
      + `before the devices are named: ${unnamed}, named after Start: ${named[0]} (USB ${named[1]}), by name ${namedByName}, another default later ${later}; never named: ${never.join(', ')}`);
}

// ---------- the four themes (#77): their tokens in public/style.css, read as a browser would ----------
{
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, sel, body]) => ({
    selectors: sel.split(',').map((s) => s.trim()),
    decls: [...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()] as [string, string]),
  }));
  /** The custom properties <html data-theme="id"> gets: :root's first (less specific), then html[data-theme…] rules in order. */
  const tokens = (id: string) => {
    const own = (s: string) => s === `html[data-theme="${id}"]` || (s === 'html[data-theme^="sens"]' && id.startsWith('sens'));
    const props: Map<string, string> = new Map();
    for (const pass of [(s: string) => s === ':root', own]) for (const r of rules) if (r.selectors.some(pass)) for (const [k, v] of r.decls) props.set(k, v);
    const resolve = (v: string, depth = 0): string => (depth > 5 ? v : v.replace(/var\((--[\w-]+)\)/g, (_, k) => resolve(props.get(k) ?? `missing ${k}`, depth + 1)));
    return new Map([...props].map(([k, v]) => [k, resolve(v)]));
  };
  /** [r, g, b, a] of #rgb, #rrggbb or rgba(). */
  const rgba = (c: string) => {
    const hex = c.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i)?.[1];
    if (hex) return [...(hex.length === 3 ? hex.replace(/./g, '$&$&') : hex).match(/../g) as string[]].map((h) => parseInt(h, 16)).concat(1);
    const fn = c.match(/^rgba?\(([^)]+)\)$/)?.[1].split(',').map(Number);
    if (fn && fn.length >= 3) return [fn[0], fn[1], fn[2], fn[3] ?? 1];
    throw new Error(`not a colour: ${c}`);
  };
  const over = (top: number[], ground: number[]) => top.slice(0, 3).map((x, i) => x * top[3] + ground[i] * (1 - top[3])); // alpha blended
  const luminance = (rgb: number[]) => rgb.map((x) => x / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)).reduce((sum, x, i) => sum + x * [0.2126, 0.7152, 0.0722][i], 0);
  const contrast = (fg: string, bg: string) => {
    const ground = rgba(bg);
    const [a, b] = [luminance(over(rgba(fg), ground)), luminance(ground.slice(0, 3))].sort((x, y) => y - x);
    return (a + 0.05) / (b + 0.05);
  };

  const THEME_IDS = ['simple-dark', 'simple-light', 'sens-dark', 'sens-light'];
  const COLOURS = ['bg', 'surface', 'text', 'muted', 'faint', 'partial', 'border', 'control-border', 'accent', 'accent-text', 'mark', 'primary-bg', 'primary-fg',
    'primary-hover-bg', 'primary-hover-fg', 'hover-bg', 'hover-fg', 'header-bg', 'header-fg', 'header-muted', 'header-rule', 'chip-fg', 'header-ok', 'header-warn', 'header-bad',
    'ok', 'warn', 'bad', 'mic-1', 'mic-2', 'mic-3', 'mic-4', 'on-mic', 'stage-bg', 'stage-fg', 'stage-dim',
    'stage-accent', 'stage-ok', 'stage-mic-1', 'stage-mic-2', 'stage-mic-3', 'stage-mic-4', 'toolbar-bg', 'toolbar-fg', 'toolbar-line'].map((k) => `--${k}`);
  const themes = new Map(THEME_IDS.map((id) => [id, tokens(id)]));
  const notColours = [...themes].flatMap(([id, tk]) => COLOURS.filter((k) => {
    try {
      return !tk.has(k) || (tk.get(k) !== 'transparent' && !rgba(tk.get(k) as string));
    } catch {
      return true;
    }
  }).map((k) => `${id} ${k}=${tk.get(k)}`));
  // Simple dark and Simple light keep the colours they had before #77, apart from the ones lifted to 4.5:1 then: --faint
  // in both, --partial in Simple light. (Their shapes and type are the SENS themes' since 2026-12-19; the colours stayed.)
  // The speaker colours are the same in every theme: the dark set in the dark themes.
  const before: Record<string, Record<string, string>> = {
    'simple-dark': { bg: '#141412', surface: '#1d1c1a', text: '#ecebe7', muted: '#a19d95', faint: '#8a857c', border: '#2f2d2a', accent: '#f97316', 'accent-text': '#1a0d02', ok: '#4ade80', warn: '#fbbf24', bad: '#f87171', partial: '#8f8a81', 'mic-1': '#60a5fa', 'mic-2': '#fb923c', 'mic-3': '#34d399', 'mic-4': '#c084fc' },
    'simple-light': { bg: '#f6f5f2', surface: '#ffffff', text: '#1c1b19', muted: '#6f6b64', faint: '#736e68', border: '#e4e1da', accent: '#c2410c', 'accent-text': '#ffffff', ok: '#15803d', warn: '#b45309', bad: '#b91c1c', partial: '#77726a', 'mic-1': '#1d4ed8', 'mic-2': '#b45309', 'mic-3': '#047857', 'mic-4': '#7e22ce' },
  };
  const micsOf = (id: string) => [1, 2, 3, 4].map((n) => themes.get(id)?.get(`--mic-${n}`)?.toLowerCase()).join();
  const changed = Object.entries(before).flatMap(([id, values]) => Object.entries(values).filter(([k, v]) => themes.get(id)?.get(`--${k}`)?.toLowerCase() !== v).map(([k]) => `${id} --${k}=${themes.get(id)?.get(`--${k}`)}`));
  const micsKept = micsOf('sens-dark') === micsOf('simple-dark') && micsOf('sens-light') === micsOf('simple-light');
  t.check('UNIT-THEME-01', 'each of the four themes gives every colour token a colour; Simple dark and Simple light keep today\'s values but the lifted --faint (and --partial in light); the speaker colours are the same in the SENS themes',
    themes.size === 4 && !notColours.length && !changed.length && micsKept,
    [notColours.length && `not a colour: ${notColours.join(', ')}`, changed.length && `changed: ${changed.join(', ')}`, !micsKept && 'the SENS themes have other speaker colours'].filter(Boolean).join('; ') || `${COLOURS.length} tokens × 4`);

  // The design's contrast table (issue #77): text 4.5:1, large text and non-text 3:1. Older captions are large text.
  const PAIRS: [fg: string, bg: string, min: number, what: string][] = [
    ['--text', '--surface', 4.5, 'text on a card'], ['--text', '--bg', 4.5, 'text on the page'], ['--muted', '--bg', 4.5, 'labels on the page'],
    ['--muted', '--surface', 4.5, 'notes in the drawer'], ['--faint', '--surface', 4.5, 'timestamps'], ['--faint', '--bg', 4.5, 'the footer'],
    ['--partial', '--surface', 4.5, 'live text'], ['--accent', '--surface', 3, 'the focus ring, sliders, values'], ['--accent-text', '--accent', 4.5, 'text on the accent'],
    ['--primary-fg', '--primary-bg', 4.5, 'the Start label'], ['--header-fg', '--header-bg', 4.5, 'the header'], ['--header-muted', '--header-bg', 4.5, 'the status in the header'],
    // Since 2026-12-19 every theme has the header band, the chip on it, outlined controls and buttons that invert under the pointer.
    ['--chip-fg', '--header-rule', 4.5, 'the language chip'], ['--header-rule', '--header-bg', 3, 'the rule under the header'],
    ['--header-ok', '--header-bg', 3, 'the header\'s ready light'], ['--header-warn', '--header-bg', 3, 'the header\'s loading light'], ['--header-bad', '--header-bg', 3, 'the header\'s error light'],
    ['--hover-fg', '--hover-bg', 4.5, 'a button under the pointer'], ['--primary-hover-fg', '--primary-hover-bg', 4.5, 'Start under the pointer'],
    ['--control-border', '--bg', 3, 'a control\'s outline'], ['--control-border', '--surface', 3, 'a control\'s outline on a card'],
    ['--bad', '--bg', 4.5, 'errors'], ['--bad', '--surface', 4.5, 'errors on a card'], ['--warn', '--bg', 4.5, 'the behind banner'],
    ['--mic-1', '--surface', 4.5, 'speaker 1'], ['--mic-2', '--surface', 4.5, 'speaker 2'], ['--mic-3', '--surface', 4.5, 'speaker 3'], ['--mic-4', '--surface', 4.5, 'speaker 4'],
    // The full design of 2026-12-19: each mic has a tile in its colour with its number on it, and its meter and state on the page's ground.
    ['--on-mic', '--mic-1', 4.5, 'the number on mic 1\'s tile'], ['--on-mic', '--mic-2', 4.5, 'the number on mic 2\'s tile'], ['--on-mic', '--mic-3', 4.5, 'the number on mic 3\'s tile'], ['--on-mic', '--mic-4', 4.5, 'the number on mic 4\'s tile'],
    ['--mic-1', '--bg', 4.5, 'mic 1\'s state on the page'], ['--mic-2', '--bg', 4.5, 'mic 2\'s state on the page'], ['--mic-3', '--bg', 4.5, 'mic 3\'s state on the page'], ['--mic-4', '--bg', 4.5, 'mic 4\'s state on the page'],
    ['--stage-fg', '--stage-bg', 4.5, 'captions'], ['--stage-dim', '--stage-bg', 3, 'older captions'], ['--stage-accent', '--stage-bg', 3, 'the caption caret'],
    ['--stage-mic-1', '--stage-bg', 4.5, 'captions of speaker 1'], ['--stage-mic-2', '--stage-bg', 4.5, 'captions of speaker 2'],
    ['--stage-mic-3', '--stage-bg', 4.5, 'captions of speaker 3'], ['--stage-mic-4', '--stage-bg', 4.5, 'captions of speaker 4'],
  ];
  const low: string[] = [];
  let lowest = Infinity;
  for (const [id, tk] of themes) {
    for (const [fg, bg, min, what] of PAIRS) {
      try {
        const ratio = contrast(tk.get(fg) as string, tk.get(bg) as string);
        lowest = Math.min(lowest, ratio / min);
        if (ratio < min) low.push(`${id}: ${what} ${ratio.toFixed(2)}:1`);
      } catch (err: any) {
        low.push(`${id}: ${what}: ${err.message}`);
      }
    }
    // The toolbar floats over the captions, so its ground is its own colour over the projector's.
    const toolbar = `rgb(${over(rgba(tk.get('--toolbar-bg') as string), rgba(tk.get('--stage-bg') as string)).join(',')})`;
    if (contrast(tk.get('--toolbar-fg') as string, toolbar) < 4.5) low.push(`${id}: the projector toolbar`);
  }
  // The header is a band of its own colour in every theme (deep green in the SENS themes, dark grey in the Simple ones,
  // light page or not), so its lights and its rule are checked on it: the --header-* pairs above.
  t.check('UNIT-THEME-02', 'every text pair of the design\'s contrast table is 4.5:1 or better in all four themes (older captions, the caret, the focus ring and the outlines of controls 3:1); the projector toolbar 4.5:1; the header\'s lights and its rule 3:1 on the header, in every theme',
    !low.length, low.join('; ') || `${PAIRS.length + 1} pairs × 4 themes, the closest at ${lowest.toFixed(2)}× its minimum`);

  // index.html sets the theme before the first paint with its own copy of the rule; it must accept the four ids
  // (web/theme.ts THEMES) and nothing else, e.g. the projector's old colour names.
  const boot = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8').match(/\/(\^\(simple\|sens\)[^/]*)\/\.test\(theme\)/)?.[1];
  const ids = [...fs.readFileSync(path.join(ROOT, 'web', 'theme.ts'), 'utf8').matchAll(/^ {2}'([\w-]+)': '[^']+',$/gm)].map((m) => m[1]);
  const pattern = boot ? new RegExp(boot) : null;
  const others = ['dark', 'contrast', 'light', 'sens-darker', 'simple', ''];
  t.check('UNIT-THEME-03', 'the theme index.html sets before the first paint is one of web/theme.ts\'s THEMES: all four accepted, nothing else (not the projector\'s old dark, contrast or light)',
    Boolean(pattern) && ids.join() === THEME_IDS.join() && ids.every((id) => pattern?.test(id)) && !others.some((x) => pattern?.test(x)), `${boot ?? 'no boot script found'}; THEMES ${ids.join(', ')}`);
}

// ---------- the desktop app's port: the same at every launch, so the page keeps what it stored (#77 review) ----------
{
  const host = '127.0.0.1';
  const preferred = await tryPort(0, host); // a port free right now stands in for APP_PORT, which may be in use here
  const free = await appPort(host, { preferred });
  const holder = net.createServer();
  await new Promise<void>((resolve) => holder.listen(preferred, host, resolve));
  const taken = await appPort(host, { preferred });
  const takenWorks = await tryPort(taken.port, host).then(() => true, () => false);
  holder.close();
  const test = await appPort(host, { test: true, preferred });
  t.check('UNIT-PORT-01', 'the desktop app serves its page on one fixed port while it is free, so the theme, mics and projector settings are kept between launches; on another free port when it is taken; automated checks always on a free one',
    free.port === preferred && free.fixed && taken.port !== preferred && !taken.fixed && takenWorks && !test.fixed && APP_PORT > 1024 && APP_PORT < 49152,
    `free: ${free.port} (fixed ${free.fixed}); taken: ${taken.port} (fixed ${taken.fixed}, usable ${takenWorks}); test: ${test.port}; APP_PORT ${APP_PORT}`);
}

// ---------- npm run benchmark-then-stress: set up this computer, the benchmark, then the stress tier ----------
{
  const order: string[] = [];
  const step = (name: string, code: number, ready = true) => ({ name, ready, run: () => (order.push(name), code) });
  const quiet = () => {};
  const failedFirst = runInTurn([step('benchmark', 3), step('stress', 0)], quiet); // the stress tier still runs
  const bothPass = runInTurn([step('benchmark', 0), step('stress', 0)], quiet);
  const notReady = runInTurn([step('benchmark', 0, false), step('stress', 0)], quiet); // left out, counted as a failure
  const command = (JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts ?? {})['benchmark-then-stress'];
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'setup-tests.ts'), 'utf8');
  const runs = source.slice(source.indexOf('runInTurn(['));
  const [bench, stress] = [runs.indexOf("'scripts/benchmark-suite.ts'"), runs.indexOf("'test/run-all.ts', 'stress'")];
  t.check('UNIT-SETUP-01', 'npm run benchmark-then-stress is the setup script\'s --run: the benchmark, then the stress tier once it has ended, also after the benchmark failed; a run that is not ready is left out and fails the command',
    order.join() === 'benchmark,stress,benchmark,stress,stress' && failedFirst === 3 && bothPass === 0 && notReady === 1
      && command === 'node scripts/setup-tests.ts --run' && bench > 0 && stress > bench,
    `ran ${order.join(', ')}; exit codes ${failedFirst}, ${bothPass}, ${notReady}; npm script ${JSON.stringify(command)}; in the script the benchmark ${bench > 0 && stress > bench ? 'comes before' : 'does not come before'} the stress tier`);

  // Its setup runs npm ci only when node_modules is not what the lockfile pins, judged by versions, not the files' times.
  const root = scratch('installed-as-locked');
  const lockfile = (packages: object) => JSON.stringify({ name: 'x', lockfileVersion: 3, packages });
  const pinned = { '': { name: 'x' }, 'node_modules/ws': { version: '8.22.0' }, 'node_modules/@esbuild/win32-x64': { version: '0.25.0', optional: true } };
  const record = (file: string, packages: object, older = false) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lockfile(packages));
    if (older) fs.utimesSync(file, new Date(2026, 0, 1), new Date(2026, 0, 1));
  };
  const lockPath = path.join(root, 'package-lock.json');
  const hidden = path.join(root, 'node_modules', '.package-lock.json');
  const nothing = installedAsLocked(root);
  record(lockPath, pinned);
  record(hidden, { 'node_modules/ws': { version: '8.22.0' } }, true); // older than the lockfile, the same versions
  const same = installedAsLocked(root);
  record(hidden, { 'node_modules/ws': { version: '8.18.0' } });
  const other = installedAsLocked(root);
  record(hidden, {});
  const missing = installedAsLocked(root);
  t.check('UNIT-SETUP-02', 'the setup script runs npm ci only when node_modules is not what package-lock.json pins: an install older than the lockfile with its versions counts as installed; another version, a missing package or no install at all does not; a package optional for another system is not needed',
    !nothing && same && !other && !missing, `no install ${nothing}; older, same versions ${same}; another version ${other}; a package missing ${missing}`);
}

// ---------- WAV files ----------
const tone = Float32Array.from({ length: SR }, (_, i) => 0.5 * Math.sin(i / 10));
const round = decodeWav(encodeWav(tone));
t.check('UNIT-WAV-01', '16-bit WAV round trip', round.sampleRate === SR && round.samples.length === SR && round.samples.every((s, i) => Math.abs(s - tone[i]) < 1e-4));
const dir = scratch('unit');
const wavFile = path.join(dir, 'growing.wav');
const writer = new WavWriter(wavFile);
writer.append(tone.subarray(0, 8000));
const half = decodeWav(fs.readFileSync(wavFile)).samples.length;
writer.append(tone.subarray(8000));
writer.close();
t.check('UNIT-WAV-02', 'a WAV being written is playable after every chunk', half === 8000 && decodeWav(fs.readFileSync(wavFile)).samples.length === SR);

/**
 * Pretends the disk has `free` bytes left for the files opened while it is in place whose names end in one of `kinds`
 * (WAVs unless given), as a real disk behaves: a write that does not fit is cut short without an error, and the next
 * one fails with ENOSPC; rewriting bytes a file already has needs no room, and cutting a file shorter gives room back.
 * A write without a position goes to the end of the file. appendFileSync goes the same way: Node writes a string
 * straight from C++, past these functions, so the stand-in does here what Node does for a Buffer.
 * open() counts those files still open; restore() puts the real fs back.
 */
function smallDisk(free, kinds = ['.wav']) {
  const real = { openSync: fs.openSync, writeSync: fs.writeSync, ftruncateSync: fs.ftruncateSync, closeSync: fs.closeSync, appendFileSync: fs.appendFileSync } as any; // called with whatever the stand-ins got
  const sizes = new Map(); // fd -> bytes in the file
  const onDisk = (file) => kinds.some((kind) => String(file).endsWith(kind));
  const full = () => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', syscall: 'write' });
  // The stand-ins take whatever the real functions take; Node's overloads are not restated here.
  fs.openSync = ((file, ...rest) => {
    const fd = real.openSync(file, ...rest);
    if (onDisk(file)) sizes.set(fd, fs.fstatSync(fd).size);
    return fd;
  }) as any;
  fs.writeSync = ((fd, buf, offset, length, position) => {
    if (!sizes.has(fd)) return real.writeSync(fd, buf, offset, length, position);
    const size = sizes.get(fd);
    const at = position ?? size;
    const fits = Math.min(length, size + free - at);
    if (fits <= 0) throw full();
    const n = real.writeSync(fd, buf, offset, fits, at);
    const grown = Math.max(0, at + n - size);
    free -= grown;
    sizes.set(fd, size + grown);
    return n;
  }) as any;
  fs.ftruncateSync = ((fd, length = 0) => {
    if (sizes.has(fd)) {
      if (length - sizes.get(fd) > free) throw full();
      free -= length - sizes.get(fd);
      sizes.set(fd, length);
    }
    real.ftruncateSync(fd, length);
  }) as any;
  fs.closeSync = ((fd) => {
    sizes.delete(fd);
    real.closeSync(fd);
  }) as any;
  fs.appendFileSync = ((file, data, ...rest) => {
    if (!onDisk(file)) return real.appendFileSync(file, data, ...rest);
    const buf = Buffer.from(data);
    const fd = fs.openSync(file, 'a');
    try {
      for (let at = 0; at < buf.length;) at += fs.writeSync(fd, buf, at, buf.length - at);
    } finally {
      fs.closeSync(fd);
    }
  }) as any;
  return { open: () => sizes.size, restore: () => Object.assign(fs, real) };
}

// The disk fills up (#1): room for the header and 12,345½ samples, so chunk 8 is cut short and then fails.
let disk = smallDisk(44 + 2 * 12345 + 1);
const fullWav = path.join(dir, 'full.wav');
const filling = new WavWriter(fullWav);
let full: any = null; // the error the full disk threw
let chunk = 0;
try {
  for (; chunk < 10; chunk++) filling.append(tone.subarray(0, 1600));
} catch (err) {
  full = err;
}
disk.restore();
const kept = fs.readFileSync(fullWav).readUInt32LE(40) / 2;
filling.append(tone.subarray(0, 1600)); // room again (Save audio ticked again): the file carries on
filling.close();
const grown = fs.readFileSync(fullWav);
t.check('UNIT-WAV-03', 'a disk that fills up: the chunk that does not fit throws ENOSPC; the WAV keeps every whole sample written, header included, and carries on once there is room',
  full?.code === 'ENOSPC' && chunk === 7 && kept === 12345 && grown.readUInt32LE(40) === 2 * (12345 + 1600) && grown.length === 44 + 2 * (12345 + 1600) && decodeWav(grown).samples.length === 12345 + 1600,
  `${full?.code ?? 'no error'} on chunk ${chunk + 1}; the header kept ${kept} of the 12,345 samples that fit; then ${grown.readUInt32LE(40) / 2} samples in the header, ${(grown.length - 44) / 2} in the file`);
// A calibration saved on a disk that fills up while the WAV is written (#83): neither file stays, another recording
// under the name is left as it is, and the save goes through once there is room. Its name in the file name: whole
// letters, at most 40, no dash where the 40 cut it.
{
  const calDir = scratch('calibration-full');
  const now = new Date(2026, 11, 19, 15, 0, 0);
  const take = { samples: tone.subarray(0, 16000), marks: [{ id: 'S', kind: 'silence' as const, start: 0, end: 1 }], name: 'Ana', now };
  const first = saveRecording(calDir, take);
  const onDisk = (shown: string) => path.resolve(ROOT, shown.replace(/^"|"$/g, '')); // typed(): relative to the app, quoted if need be
  const firstWav = onDisk(first.wav);
  const firstBytes = fs.readFileSync(firstWav);
  const calDisk = smallDisk(1000); // room for 1000 bytes of the next WAV (32 KB)
  let calFull: any = null;
  try {
    saveRecording(calDir, take);
  } catch (err) {
    calFull = err;
  }
  calDisk.restore();
  const leftAfterFull = fs.readdirSync(calDir).sort();
  const second = saveRecording(calDir, take);
  const slugs = {
    cut: nameSlug(`${'A'.repeat(39)} B`), // the 40th character a dash
    astral: nameSlug('𝒜'.repeat(45)), // letters of two UTF-16 units each
    ends: nameSlug(' - Ion - Popescu - '),
  };
  t.check('UNIT-CAL-15', 'a calibration saved on a disk that fills while its WAV is written: ENOSPC, no half WAV or marks left, another recording under the name untouched; saved again once there is room; the name in the file name keeps whole letters, at most 40, with no dash at either end, also where the 40 cut it',
    calFull?.code === 'ENOSPC' && leftAfterFull.length === 2 && fs.readFileSync(firstWav).equals(firstBytes)
      && /_Ana-2\.wav$/.test(onDisk(second.wav)) && fs.readdirSync(calDir).length === 4
      && slugs.cut === 'A'.repeat(39) && slugs.astral === '𝒜'.repeat(40) && slugs.ends === 'Ion-Popescu',
    `${calFull?.code ?? 'no error'}; left after it: ${leftAfterFull.join(' ')}; then saved ${path.basename(onDisk(second.wav))}, ${fs.readdirSync(calDir).length} files; names: ${slugs.cut.length} characters ending "${slugs.cut.slice(-2)}", ${[...slugs.astral].length} two-unit letters, "${slugs.ends}"`);
}
{
  // UNIT-CAL-20: enough to calibrate on (POST /calibrate answers 422 otherwise): 15 read sentences and 30 s of free talk.
  const script = calibrationScript();
  const marksOf = (read: number, talk: number | null) => [
    { id: 'S', kind: 'silence' as const, start: 0, end: 10 },
    ...script.filter((i) => i.kind === 'read').slice(0, read).map((i, k) => ({ id: i.id, kind: 'read' as const, start: 10 + 5 * k, end: 14 + 5 * k, text: i.text })),
    ...(talk === null ? [] : [{ id: 'F', kind: 'free' as const, start: 200, end: 200 + talk }]),
  ];
  const cases = { r14: tooShort(marksOf(14, 60)), r15: tooShort(marksOf(15, 30)), r20: tooShort(marksOf(20, 60)), talk29: tooShort(marksOf(20, 29.5)), noTalk: tooShort(marksOf(20, null)), one: tooShort(marksOf(1, 60)) };
  t.check('UNIT-CAL-20', 'enough to calibrate on: 15 read sentences and 30 s of free talk pass (20 and 60 s too); 14 sentences, 29.5 s of free talk or none are too short, each saying what was read and what is needed; one sentence in the singular',
    cases.r15 === null && cases.r20 === null && cases.r14 === 'Only 14 of the sentences were read: a calibration needs 15.' && cases.talk29 === 'The free talk lasted 29 s: a calibration needs 30 s of it.'
      && cases.noTalk === 'The free talk lasted 0 s: a calibration needs 30 s of it.' && cases.one === 'Only 1 of the sentences was read: a calibration needs 15.',
    Object.entries(cases).map(([k, v]) => `${k}: ${v ?? 'enough'}`).join('; '));
}
disk = smallDisk(0);
let refused: any = null;
try {
  new WavWriter(path.join(dir, 'none.wav')).close();
} catch (err) {
  refused = err;
}
const leftOpen = disk.open();
disk.restore();
let again = 'started';
try {
  new WavWriter(path.join(dir, 'none.wav')).close(); // room again, Save audio ticked again: a new WavWriter never overwrites
} catch (err: any) {
  again = err.code;
}
t.check('UNIT-WAV-04', 'a WAV started on a full disk: ENOSPC; the file is neither left open nor left behind, so it starts once there is room',
  refused?.code === 'ENOSPC' && leftOpen === 0 && again === 'started', `${refused?.code ?? 'no error'}; ${leftOpen} file(s) left open; once there is room: ${again}`);
const keptFile = path.join(dir, 'kept.wav');
fs.writeFileSync(keptFile, encodeWav(tone));
let overwrote = 'opened it';
try {
  new WavWriter(keptFile).close();
} catch (err: any) {
  overwrote = err.code;
}
t.check('UNIT-WAV-05', 'a WAV writer never overwrites a file: it refuses one that exists and leaves it as it was',
  overwrote === 'EEXIST' && fs.readFileSync(keptFile).equals(encodeWav(tone)), `${overwrote}; the file has ${fs.statSync(keptFile).size} of ${encodeWav(tone).length} bytes`);

// A reconnect carries the WAV on (#10): the server was killed after a chunk's samples and before its header.
const goneOn = path.join(dir, 'resumed.wav');
const before = new WavWriter(goneOn);
before.append(tone.subarray(0, 8000));
before.close();
fs.appendFileSync(goneOn, Buffer.alloc(2 * 100 + 1)); // 100 samples and half of one, not in the header
const carried = new WavWriter(goneOn, { resume: true });
carried.append(tone.subarray(8000));
carried.close();
const resumedWav = decodeWav(fs.readFileSync(goneOn));
const fresh = new WavWriter(path.join(dir, 'resumed-new.wav'), { resume: true }); // nothing to carry on: a new file
fresh.append(tone.subarray(0, 1600));
fresh.close();
t.check('UNIT-WAV-06', 'a resumed WAV writer carries on an existing file after its last whole sample, header fixed; with no file it starts one',
  resumedWav.samples.length === 8000 + 100 + 8000 && Math.abs((resumedWav.samples.at(-1) as number) - (tone.at(-1) as number)) < 1e-4
    && decodeWav(fs.readFileSync(path.join(dir, 'resumed-new.wav'))).samples.length === 1600,
  `${resumedWav.samples.length} samples (want 16,100)`);

// ---------- segmenter (loudness detector: deterministic) ----------
const timing = { silenceMs: 700, preRollMs: 300, minSpeechMs: 250, maxSegmentSec: 20 };
const quiet = (sec) => Float32Array.from({ length: Math.round(sec * SR) }, (_, i) => 0.0004 * Math.sin(i * 1.7));
// Speech-like: 250 ms syllables with 100 ms gaps, so the loudness detector doesn't take it for steady noise.
const loud = (sec) => Float32Array.from({ length: Math.round(sec * SR) }, (_, i) => ((i % 5600) < 4000 ? 0.1 : 0.0004) * Math.sin(i / 6));
function segment(audio, extra = {}) {
  const events: any[] = []; // { type: 'start' | 'segment' | 'discard', id, ... }
  const seg = new Segmenter({
    ...timing,
    ...extra,
    detector: new EnergyDetector({ minRms: 0.006, noiseRatio: 3 }),
    onSpeechStart: (id) => events.push({ type: 'start', id }),
    onSegment: (s) => events.push({ type: 'segment', ...s }),
    onDiscard: (id) => events.push({ type: 'discard', id }),
  });
  for (let i = 0; i < audio.length; i += 1600) seg.push(audio.subarray(i, i + 1600));
  return { seg, events, segments: events.filter((e) => e.type === 'segment') };
}
let r = segment(concat(quiet(1), loud(1.5), quiet(1.5)));
const s0 = r.segments[0];
t.check('UNIT-SEG-01', 'speech becomes one segment with ~0.3 s lead-in and a short tail',
  r.segments.length === 1 && Math.abs(s0.start - 0.75) < 0.15 && Math.abs(s0.end - 2.7) < 0.15, r.segments.map((s) => `${s.start.toFixed(2)}–${s.end.toFixed(2)}`).join(' '));
r = segment(concat(quiet(1), loud(0.1), quiet(1.5)));
t.check('UNIT-SEG-02', 'a click shorter than the minimum speech is discarded', r.segments.length === 0 && r.events.some((e) => e.type === 'discard'));
r = segment(concat(quiet(1), loud(25), quiet(1.5)));
t.check('UNIT-SEG-03', 'speech longer than the longest sentence is split', r.segments.length === 2 && r.segments[0].end - r.segments[0].start <= 20.1, r.segments.map((s) => `${(s.end - s.start).toFixed(1)} s`).join(', '));
r = segment(concat(quiet(1), loud(2)));
r.seg.flush();
t.check('UNIT-SEG-04', 'Stop (flush) ends the sentence being spoken', r.events.filter((e) => e.type === 'segment').length === 1);
let next = 100;
r = segment(concat(quiet(1), loud(1.5), quiet(1.5)), { startFrame: 500, newId: () => next++ });
t.check('UNIT-SEG-05', 'a segmenter added mid-session uses the session clock and shared ids',
  r.segments[0]?.id === 100 && r.segments[0].start > 500 * 0.032, `id ${r.segments[0]?.id}, start ${r.segments[0]?.start.toFixed(2)} s`);

// ---------- changing the mics mid-session (loudness detector: deterministic) ----------
// The page sends 1600-sample chunks, so a segmenter usually holds part of a frame when the mics change
// (every 23 chunks: 448 samples, 28 ms). Mic 1 speaks at 32 s, mic 2 at 36 s; before that the session goes
// 1 ↔ 2 mics `changes` times, ending on two (none: two mics from the start).
async function layouts(changes) {
  const PHASE = 23;
  const sent: any[] = [];
  const out = scratch('layout');
  const conf = { ...structuredClone(config), transcriptsDir: out, vad: { ...config.vad, engine: 'energy' } };
  const stub = { supportsPrompt: false, avgMs: 10, tryTranscribe: () => null, transcribe: async () => ({ text: 'o propoziție', model: 'stub', ms: 1 }) };
  const session = new Session({ send: (m) => sent.push(m), transcriber: stub, config: conf });
  const mics = [concat(quiet(32), loud(1.5), quiet(5.5)), concat(quiet(36), loud(1.5), quiet(1.5))];
  let drift = 0; // largest gap, in samples, between the audio sent and a mic's frame clock
  for (let c = 0; c * 1600 < mics[0].length; c++) {
    const count = c >= PHASE * changes || Math.floor(c / PHASE) % 2 ? 2 : 1;
    const frame = new Float32Array(count * 1600);
    for (let mic = 0; mic < count; mic++) frame.set(mics[mic].subarray(c * 1600, (c + 1) * 1600), mic * 1600);
    session.audio(frame, count);
    for (const { segmenter } of session.mics) drift = Math.max(drift, Math.abs((c + 1) * 1600 - (segmenter.frameIndex * 512 + segmenter.leftover.length)));
  }
  session.flush();
  await sleep(50);
  session.close();
  fs.rmSync(out, { recursive: true, force: true });
  const finals = sent.filter((m) => m.type === 'final' && m.text);
  return { drift, starts: [0, 1].map((mic) => finals.find((f) => f.mic === mic)?.start) };
}
const steady = await layouts(0);
const moved = await layouts(11);
t.check('UNIT-SESS-06', 'changing the mics (1 ↔ 2, 11 times) keeps every mic\'s clock on the audio sent',
  steady.drift === 0 && moved.drift === 0, `${moved.drift} samples (${((moved.drift / SR) * 1000).toFixed(0)} ms) behind`);
t.check('UNIT-SESS-07', 'after 11 mic changes each mic\'s sentence starts when it does without them',
  moved.starts.every((s, mic) => Math.abs(s - steady.starts[mic]) < 0.016),
  moved.starts.map((s, mic) => `mic ${mic + 1}: ${s?.toFixed(3)} s (${steady.starts[mic]?.toFixed(3)} s without)`).join(', '));

// ---------- a reconnect carries the transcript on (#10; loudness detector, stand-in model) ----------
// One mic, Save audio on, a sentence at 1 s. The connection drops; the page reconnects and tells the new connection the
// transcript's name and the 4 s of audio it had sent, then the same again: the second sentence is 4 s after the first (the line's time is where its speech starts, with
// a little lead-in, so 0:00 and 0:04).
async function reconnects(resumeWith) {
  const out = scratch('resume');
  const conf = { ...structuredClone(config), transcriptsDir: out, vad: { ...config.vad, engine: 'energy' } };
  const stub = { supportsPrompt: false, avgMs: 10, tryTranscribe: () => null, transcribe: async () => ({ text: 'o propoziție', model: 'stub', ms: 1 }) };
  const talk = concat(quiet(1), loud(1.5), quiet(1.5));
  const connect = async (resume?: any, others: any[] = []) => {
    const sent: any[] = [];
    const session = new Session({ send: (m) => sent.push(m), transcriber: stub, config: conf });
    session.setOptions({ saveAudio: true });
    if (resume) session.resume(resume, others);
    for (let i = 0; i < talk.length; i += 1600) session.audio(talk.slice(i, i + 1600));
    session.flush();
    await sleep(50);
    return { session, sent, name: sent.find((m) => m.type === 'file')?.name };
  };
  const one = await connect();
  one.session.close();
  const two = await connect(resumeWith(one.name, talk.length));
  two.session.close();
  const files = fs.readdirSync(out).sort();
  const txt = files.filter((f) => f.endsWith('.txt')).map((f) => fs.readFileSync(path.join(out, f), 'utf8'));
  const wavs = files.filter((f) => f.endsWith('.wav')).map((f) => decodeWav(fs.readFileSync(path.join(out, f))).samples.length / SR);
  // Another connection still writing the transcript: a second one cannot take it over.
  const busy = await connect();
  const thief = await connect({ name: busy.name, samples: 0 }, [busy.session]);
  busy.session.close();
  thief.session.close();
  fs.rmSync(out, { recursive: true, force: true });
  return { files, txt, wavs, starts: two.sent.filter((m) => m.type === 'final' && m.text).map((m) => m.start), names: [one.name, two.name], taken: thief.name !== busy.name };
}
const resumed = await reconnects((name, samples) => ({ name, samples }));
t.check('UNIT-SESS-19', 'a reconnect that tells the server its transcript and audio carries on the same .txt and WAV, the clock going on',
  resumed.names[0] === resumed.names[1] && resumed.txt.length === 1 && resumed.txt[0] === '[00:00] o propoziție\n[00:04] o propoziție\n'
    && resumed.wavs.length === 1 && Math.abs(resumed.wavs[0] - 8) < 0.01 && Math.abs(resumed.starts[0] - 4.7) < 0.5,
  `${resumed.files.join(', ')}; ${JSON.stringify(resumed.txt)}; WAV ${resumed.wavs.map((w) => `${w.toFixed(2)} s`).join(', ')}`);
const refusedNames = await Promise.all([
  reconnects(() => ({ name: '../../escape', samples: 64000 })),
  reconnects(() => ({ name: '2020-01-01_00-00-00', samples: 64000 })), // no such transcript
]);
t.check('UNIT-SESS-20', 'a reconnect naming a transcript that is not there (or not a name), or that another connection is writing, starts a new file; the clock still goes on',
  refusedNames.every((r) => r.names[0] !== r.names[1] && r.txt.length === 2 && r.txt.includes('[00:04] o propoziție\n')) && resumed.taken,
  refusedNames.map((r) => r.files.join(', ')).join(' | ') + (resumed.taken ? '' : '; a second connection took over an open transcript'));

// ---------- a model slower than the talk (#9; loudness detector, stand-in model) ----------
// One mic, a sentence every 4 s for 60 s. `slow`: the model answers nothing until the audio is all sent, then
// finishes the queue one sentence at a time; otherwise it answers at once.
async function lagging(slow) {
  const sent: any[] = [];
  const out = scratch('behind');
  const conf = { ...structuredClone(config), transcriptsDir: out, vad: { ...config.vad, engine: 'energy' } };
  const queue: ((value: TimedResult) => void)[] = [];
  const stub = { supportsPrompt: false, avgMs: 10, tryTranscribe: () => null,
    transcribe: () => (slow ? new Promise<TimedResult>((resolve) => queue.push(resolve)) : Promise.resolve({ text: 'o propoziție', model: 'stub', ms: 1 })) };
  const session = new Session({ send: (m) => sent.push(m), transcriber: stub, config: conf });
  const talk = concat(...Array.from({ length: 15 }, () => concat(quiet(1), loud(1.5), quiet(1.5))));
  const told: { at: number; seconds: number }[] = []; // at: seconds of audio sent
  for (let i = 0; i < talk.length; i += 1600) {
    const from = sent.length;
    session.audio(talk.subarray(i, i + 1600));
    await new Promise((resolve) => setImmediate(resolve)); // the page sends a chunk every 100 ms: the model gets its turn
    for (const m of sent.slice(from)) if (m.type === 'behind') told.push({ at: (i + 1600) / SR, seconds: m.seconds });
  }
  session.flush();
  const waiting = queue.length;
  while (queue.length) {
    (queue.shift() as (value: TimedResult) => void)({ text: 'o propoziție', model: 'stub', ms: 1 }); // the loop runs while the queue has one
    await sleep(1);
  }
  await sleep(20);
  const behind = sent.filter((m) => m.type === 'behind');
  session.close();
  fs.rmSync(out, { recursive: true, force: true });
  return { told, behind, waiting, finals: sent.filter((m) => m.type === 'final' && m.text).length };
}
const late = await lagging(true);
const firstTold = late.told[0];
t.check('UNIT-SESS-21', 'a model slower than the talk: the page is told once the oldest waiting sentence is more than 30 s old, and as it grows',
  firstTold && firstTold.seconds >= 30 && firstTold.seconds <= 31 && firstTold.at <= 36 && late.told.every((m, i) => !i || m.seconds - late.told[i - 1].seconds >= 5),
  late.told.map((m) => `${m.seconds} s at ${m.at.toFixed(1)} s`).join(', ') || 'never told');
t.check('UNIT-SESS-22', 'when the model catches up, the warning is cleared, and nothing was dropped',
  late.behind.at(-1)?.seconds === 0 && late.behind.filter((m) => m.seconds === 0).length === 1 && late.finals === 15 && late.waiting === 15,
  `last ${late.behind.at(-1)?.seconds} s; ${late.finals} of 15 lines (${late.waiting} were waiting)`);
const quick = await lagging(false);
t.check('UNIT-SESS-23', 'a model that keeps up: the page is never told it is behind', quick.behind.length === 0 && quick.finals === 15,
  `${quick.behind.length} messages; ${quick.finals} of 15 lines`);

// ---------- steady live text (#26; loudness detector, stand-in model) ----------
// Live guesses of one sentence the way Canary revises them: a comma and a capital come and go, the first word is
// rewritten once, a word is cut short and then finished.
const GUESSES = ['Astăzi', 'Astăzi vorbim', 'Astăzi, vorbim despre', 'Azi vorbim despre model', 'Astăzi vorbim despre modelele noi',
  'Astăzi vorbim despre modelele noi.'];
const steadyRun = (guesses) => {
  const steady = new SteadyText();
  return guesses.map((g) => steady.update(g));
};
const shownSeq = steadyRun(GUESSES);
t.check('UNIT-STEADY-01', 'a word is shown only once two guesses in a row agree on it; the first guess shows nothing',
  JSON.stringify(shownSeq) === JSON.stringify([null, 'Astăzi', 'Astăzi vorbim', 'Astăzi vorbim despre', null, 'Astăzi vorbim despre modelele noi']),
  JSON.stringify(shownSeq));
const growing = (texts) => texts.every((x, i) => !i || x.startsWith(`${texts[i - 1]} `));
t.check('UNIT-STEADY-02', 'a word once shown is never taken back: each text shown is the one before plus words, even when a guess rewrites an earlier word',
  growing(shownSeq.filter(Boolean)) && !shownSeq.some((x) => x?.includes('Azi')), shownSeq.filter(Boolean).join(' → '));
const forms = steadyRun(['bună ziua', 'Bună ziua, dragi', 'Bună, ziua dragi colegi', 'bună ziua dragi colegi.']);
t.check('UNIT-STEADY-03', 'words are compared ignoring case and punctuation, and keep the form already on screen',
  JSON.stringify(forms) === JSON.stringify([null, 'Bună ziua', 'Bună ziua dragi', 'Bună ziua dragi colegi']), JSON.stringify(forms));

// The same guesses through a session: one 5 s sentence, the stand-in answers each live guess with the next of GUESSES.
async function liveGuesses(steadyLive) {
  const sent: any[] = [];
  const out = scratch('steady');
  const conf = { ...structuredClone(config), transcriptsDir: out, vad: { ...config.vad, engine: 'energy' } };
  let n = 0;
  const stub = { supportsPrompt: false, avgMs: 10,
    tryTranscribe: () => Promise.resolve({ text: GUESSES[Math.min(n++, GUESSES.length - 1)] }),
    transcribe: async () => ({ text: 'Astăzi vorbim despre modelele noi de azi.', model: 'stub', ms: 1 }) };
  const session = new Session({ send: (m) => sent.push(m), transcriber: stub, config: conf });
  session.setOptions({ steadyLive });
  const talk = concat(quiet(1), loud(5), quiet(1.5));
  for (let i = 0; i < talk.length; i += 1600) {
    session.audio(talk.subarray(i, i + 1600));
    await new Promise((resolve) => setImmediate(resolve));
  }
  await sleep(20);
  session.close();
  fs.rmSync(out, { recursive: true, force: true });
  const texts = sent.filter((m) => m.type === 'partial' || m.type === 'final');
  return { guesses: n, partials: texts.filter((m) => m.type === 'partial'), finals: texts.filter((m) => m.type === 'final'), lastType: texts.at(-1)?.type };
}
const steadyOn = await liveGuesses(true);
const steadyOff = await liveGuesses(false);
const liveTexts = (r) => r.partials.map((m) => m.text);
const finalOn = steadyOn.finals[0];
t.check('UNIT-STEADY-04', 'Steady live text on (the default): the page gets only growing live text, and the final line replaces it under the same sentence id',
  steadyOn.guesses >= GUESSES.length && growing(liveTexts(steadyOn)) && liveTexts(steadyOn).at(-1) === 'Astăzi vorbim despre modelele noi'
    && steadyOn.finals.length === 1 && steadyOn.lastType === 'final' && steadyOn.partials.every((m) => m.id === finalOn.id) && finalOn.text === 'Astăzi vorbim despre modelele noi de azi.',
  `${steadyOn.guesses} guesses; live ${liveTexts(steadyOn).join(' → ')}; final #${finalOn?.id} "${finalOn?.text}"`);
t.check('UNIT-STEADY-05', 'Steady live text off: every guess is shown as the model wrote it, rewrites included',
  steadyOff.partials.length === steadyOff.guesses && liveTexts(steadyOff).includes('Azi vorbim despre model') && !growing(liveTexts(steadyOff)),
  `${steadyOff.guesses} guesses, ${steadyOff.partials.length} live texts`);

// ---------- the disk fills up while saving audio (#1; loudness detector, stand-in model) ----------
// Two mics: a sentence on mic 1 every 4 s for 24 s, room noise on mic 2. The WAVs have room for 8 s of both mics and
// 1,000 bytes, so mic 1's write at 8.0 s is cut short and then fails.
async function diskFills() {
  const sent: any[] = [];
  const out = scratch('full');
  const conf = { ...structuredClone(config), transcriptsDir: out, vad: { ...config.vad, engine: 'energy' } };
  const stub = { supportsPrompt: false, avgMs: 10, tryTranscribe: () => null, transcribe: async () => ({ text: 'o propoziție', model: 'stub', ms: 1 }) };
  const session = new Session({ send: (m) => sent.push(m), transcriber: stub, config: conf });
  session.setOptions({ saveAudio: true });
  const talk = concat(...Array.from({ length: 6 }, () => concat(quiet(1), loud(1.5), quiet(1.5))));
  const noise = quiet(0.1);
  const small = smallDisk(2 * 44 + 8 * 2 * 2 * SR + 1000);
  let thrown: any = null;
  try {
    for (let i = 0; i < talk.length; i += 1600) {
      const frame = new Float32Array(3200);
      frame.set(talk.subarray(i, i + 1600));
      frame.set(noise, 1600);
      session.audio(frame, 2);
    }
  } catch (err) {
    thrown = err;
  }
  small.restore();
  session.flush();
  await sleep(50);
  session.close();
  const wavs = fs.readdirSync(out).filter((f) => f.endsWith('.wav')).sort().map((f) => fs.readFileSync(path.join(out, f)));
  fs.rmSync(out, { recursive: true, force: true });
  const whole = (b) => b.length - 44 - ((b.length - 44) % 2);
  return {
    thrown,
    errors: sent.filter((m) => m.type === 'error').map((m) => m.message),
    finals: sent.filter((m) => m.type === 'final' && m.text),
    secs: wavs.map((b) => b.readUInt32LE(40) / (2 * SR)),
    playable: wavs.length === 2 && wavs.every((b) => b.readUInt32LE(40) === whole(b)),
    options: sent.filter((m) => m.type === 'options').map((m) => m.saveAudio),
  };
}
const filled = await diskFills();
const after = filled.finals.filter((f) => f.start > Math.max(...filled.secs)).length;
t.check('UNIT-SESS-08', 'the disk fills up while saving two mics: audio() never throws, one "Could not save audio", sentences keep coming, both WAVs playable up to there',
  !filled.thrown && filled.errors.length === 1 && filled.errors[0].startsWith('Could not save audio: ENOSPC') && filled.finals.length === 6 && after === 4
    && filled.playable && filled.secs.every((s) => Math.abs(s - 8) < 0.1),
  `${filled.thrown ? `audio() threw ${filled.thrown.code}; ` : ''}errors: ${filled.errors.join(' | ') || 'none'}; ${filled.finals.length} sentences, ${after} after the disk filled; WAVs ${filled.secs.map((s) => `${s.toFixed(2)} s`).join(', ')}${filled.playable ? '' : ', a header and its file differ'}`);
t.check('UNIT-SESS-12', 'when a full disk stops Save audio, the page is told once to untick its box',
  filled.options.length === 1 && filled.options[0] === false, `"options" messages: ${JSON.stringify(filled.options)}`);

// ---------- the disk fills up while saving the transcript (#19; loudness detector, stand-in model) ----------
// One mic, a sentence every 4 s, each transcribed as its own text. The disk has room for two lines and 10 bytes, so
// line 3 is cut short and then fails, as on a real disk. Then there is room again (someone deleted files), the disk
// fills again, Stop and Start are pressed, then Clear, and at last there is room again.
async function textFills() {
  const sent: any[] = [];
  const out = scratch('full-text');
  const conf = { ...structuredClone(config), transcriptsDir: out, vad: { ...config.vad, engine: 'energy' } };
  const said = (n) => `propoziția numărul ${n} din ședință`;
  let calls = 0;
  const stub = { supportsPrompt: false, avgMs: 10, tryTranscribe: () => null, transcribe: async () => ({ text: said(++calls), model: 'stub', ms: 1 }) };
  const session = new Session({ send: (m) => sent.push(m), transcriber: stub, config: conf });
  const sentence = concat(quiet(1), loud(1.5), quiet(1.5));
  const talk = async (count) => {
    for (let n = 0; n < count; n++) for (let i = 0; i < sentence.length; i += 1600) session.audio(sentence.subarray(i, i + 1600));
    await sleep(20); // the stand-in model answers
  };
  const finals = () => sent.filter((m) => m.type === 'final' && m.text);
  const files = () => sent.filter((m) => m.type === 'file' && m.kind === 'text').map((m) => path.resolve(m.path));
  const text = (file) => (file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
  let disk = smallDisk(2 * Buffer.byteLength(`[00:00] ${said(1)}\n`) + 10, ['.txt']);
  await talk(4); // line 3 is cut short and fails; 3 and 4 wait
  const whileFull = text(files()[0]);
  disk.restore();
  await talk(2); // line 5 takes 3 and 4 along
  const caughtUp = text(files()[0]);
  disk = smallDisk(0, ['.txt']);
  await talk(2); // 7 and 8 wait
  session.flush(); // Stop
  await talk(1); // Start: 9 waits
  session.reset(); // Clear: a new transcript; 7 to 9 had no room in the old one
  await talk(1); // 10 waits
  disk.restore();
  await talk(1); // 11 takes 10 along
  session.close();
  /** A .txt against the page's lines from..to: '' when it holds exactly those, whole and in order; else how it differs. */
  const differs = (txt, from, to) => {
    const want = finals().slice(from - 1, to).map((f) => `[${fmtTime(f.start)}] ${f.text}\n`);
    if (txt === want.join('')) return '';
    const got = txt.split(/(?<=\n)/);
    const missing = want.map((l, i) => !got.includes(l) && from + i).filter(Boolean);
    const odd = got.filter((l) => !want.includes(l)).map((l) => JSON.stringify(l.length > 45 ? `${l.slice(0, 45)}…` : l));
    return [missing.length && `lines ${missing.join(', ')} missing`, odd.length && `not a line: ${odd.join(', ')}`].filter(Boolean).join(', ') || 'out of order';
  };
  const told: number[] = []; // after which line each "Could not save transcript" came
  sent.forEach((m, i) => m.type === 'error' && told.push(sent.slice(0, i).filter((x) => x.type === 'final' && x.text).length));
  const result = {
    finals: finals().length,
    whileFull: differs(whileFull, 1, 2),
    caughtUp: differs(caughtUp, 1, 6),
    old: differs(text(files()[0]), 1, 6),
    fresh: files().length === 2 ? differs(text(files()[1]), 10, 11) : `${files().length} transcript files`,
    told,
    errors: [...new Set(sent.filter((m) => m.type === 'error').map((m) => m.message))],
  };
  fs.rmSync(out, { recursive: true, force: true });
  return result;
}
const tf = await textFills();
t.check('UNIT-SESS-13', 'a full disk while saving the transcript: the .txt keeps only whole lines; once there is room it catches up, every line in order; after Clear the new transcript does too',
  tf.finals === 11 && !tf.whileFull && !tf.caughtUp && !tf.old && !tf.fresh,
  `${tf.finals} sentences. While full: ${tf.whileFull || 'lines 1-2, whole'}. With room again: ${tf.caughtUp || 'lines 1-6'}. `
    + `After Clear, the old .txt: ${tf.old || 'lines 1-6'}; the new one: ${tf.fresh || 'lines 10-11'}`);
t.check('UNIT-SESS-14', 'a full disk while saving the transcript: the page is told once, and again only after a save worked, after Start (which hides its errors) and after Clear',
  tf.told.join() === '3,7,9,10' && tf.errors.length === 1 && tf.errors[0].startsWith('Could not save transcript: ENOSPC'),
  `told after lines ${tf.told.join(', ') || 'never'} (expected 3, 7, 9, 10); ${tf.errors.join(' | ')}`);

// ---------- the .txt is in speaking order (#7; loudness detector, stand-in model) ----------
// Mic 1 says a long sentence, then mic 2 a short one, taking turns. The stand-in model takes longer for longer audio,
// so the short line is transcribed first. The page shows it at once (it sorts by start); the .txt waits for mic 1's.
async function speakingOrder() {
  const sent: any[] = [];
  const out = scratch('order');
  const conf = { ...structuredClone(config), transcriptsDir: out, vad: { ...config.vad, engine: 'energy' } };
  const stub = { supportsPrompt: false, avgMs: 10, tryTranscribe: () => null,
    transcribe: async (samples) => {
      const sec = samples.length / SR;
      await sleep(sec * 30);
      return { text: sec > 2 ? 'o propoziție lungă de la primul' : 'una scurtă la al doilea', model: 'stub', ms: 1 };
    } };
  const session = new Session({ send: (m) => sent.push(m), transcriber: stub, config: conf });
  const mics = [concat(quiet(1), loud(3), quiet(4)), concat(quiet(5), loud(0.7), quiet(2.3))];
  for (let i = 0; i < mics[0].length; i += 1600) {
    const frame = new Float32Array(3200);
    mics.forEach((m, mic) => frame.set(m.subarray(i, i + 1600), mic * 1600));
    session.audio(frame, 2);
  }
  session.flush();
  await sleep(300);
  session.close();
  const finals = sent.filter((m) => m.type === 'final' && m.text);
  const file = sent.find((m) => m.type === 'file' && m.kind === 'text');
  const txt = file ? fs.readFileSync(path.resolve(file.path), 'utf8') : '';
  fs.rmSync(out, { recursive: true, force: true });
  const spoken = [...finals].sort((a, b) => a.start - b.start).map((f) => `[${fmtTime(f.start)}] Mic ${f.mic + 1}: ${f.text}\n`).join('');
  return { finals: finals.map((f) => `mic${f.mic + 1}`).join(', '), txt, spoken };
}
const so = await speakingOrder();
t.check('UNIT-SESS-15', 'mic 2\'s short line is transcribed before mic 1\'s longer one that started earlier: the .txt still has them in speaking order (as the page\'s Download), and the page gets the short line at once',
  so.finals === 'mic2, mic1' && so.txt === so.spoken,
  `page got ${so.finals || 'nothing'}; .txt ${so.txt === so.spoken ? 'in speaking order' : JSON.stringify(so.txt)}`);

// The same two sentences, the model still busy with the long one when Clear is pressed. And a live guess it finishes only
// after the sentence's final line. Both found missing by slips nobody noticed (test/planted.ts, PLANT-NEW).
{
  const sent: any[] = [];
  const out = scratch('waiting');
  const conf = { ...structuredClone(config), transcriptsDir: out, vad: { ...config.vad, engine: 'energy' as const } };
  const later: (() => void)[] = [];
  const answer = (text: string) => ({ text, model: 'stub', ms: 1 });
  let guess = (_: any) => {};
  const stub = { supportsPrompt: false, avgMs: 10,
    tryTranscribe: () => (later.length ? null : new Promise<any>((resolve) => (guess = resolve, later.push(() => {})))),
    transcribe: (samples: Float32Array) => (samples.length > 2 * SR ? new Promise<any>((resolve) => later.push(() => resolve(answer('o propoziție lungă de la primul')))) : Promise.resolve(answer('una scurtă la al doilea'))) };
  const session = new Session({ send: (m) => sent.push(m), transcriber: stub, config: conf });
  session.setOptions({ steadyLive: false }); // every guess is shown as it comes, so a late one would be too
  const mics = [concat(quiet(1), loud(3), quiet(4)), concat(quiet(5), loud(0.7), quiet(2.3))];
  for (let i = 0; i < mics[0].length; i += 1600) {
    const frame = new Float32Array(3200);
    mics.forEach((m, mic) => frame.set(m.subarray(i, i + 1600), mic * 1600));
    session.audio(frame, 2);
  }
  session.flush();
  await sleep(20);
  const early = sent.filter((m) => m.type === 'final' && m.text).map((m) => m.text);
  const file = () => fs.readdirSync(out).filter((f) => f.endsWith('.txt')).map((f) => fs.readFileSync(path.join(out, f), 'utf8')).join('');
  const waiting = file();
  session.reset();
  const cleared = file();
  t.check('UNIT-SESS-42', 'Clear while a line waits for an earlier sentence that is still with the model: the line is saved in the transcript it belongs to',
    early.join() === 'una scurtă la al doilea' && waiting === '' && /Mic 2: una scurtă la al doilea\n$/.test(cleared), `the page has "${early.join(' | ')}"; saved before Clear ${JSON.stringify(waiting)}, after it ${JSON.stringify(cleared)}`);
  for (const go of later) go();
  await sleep(20);
  const whole = sent.findIndex((m) => m.type === 'final' && m.text.startsWith('o propoziție'));
  guess(answer('o propoziție lungă'));
  await sleep(20);
  t.check('UNIT-SESS-43', 'a live guess the model finishes only after the sentence\'s final line is not shown: it would put a grey line back that nothing takes away',
    whole >= 0 && later.length > 1 && !sent.slice(whole).some((m) => m.type === 'partial'), `after the final line: ${sent.slice(whole + 1).map((m) => m.type).join(', ') || 'nothing'}`);
  session.close();
  fs.rmSync(out, { recursive: true, force: true });
}

// Mic 1 catches a cough, and mic 2's sentence starts just after it. The line waits for mic 1's, which comes to nothing:
// at Stop (`end` seconds in), or while the recording goes on.
async function afterCough(end: number) {
  const sent: any[] = [];
  const out = scratch('cough');
  const conf = { ...structuredClone(config), transcriptsDir: out, vad: { ...config.vad, engine: 'energy' } };
  const stub = { supportsPrompt: false, avgMs: 10, tryTranscribe: () => null, transcribe: async () => ({ text: 'una scurtă la al doilea', model: 'stub', ms: 1 }) };
  const session = new Session({ send: (m) => sent.push(m), transcriber: stub, config: conf });
  // The cough: 0.1 s, and one more frame 0.6 s later, too little for a sentence, but it stays open until 3.7 s.
  const mics = [concat(quiet(2), loud(0.1), quiet(0.6), loud(0.03), quiet(5)), concat(quiet(2.15), loud(0.35), quiet(5))];
  for (let i = 0; i < end * SR; i += 1600) {
    const frame = new Float32Array(3200);
    mics.forEach((m, mic) => frame.set(m.subarray(i, i + 1600), mic * 1600));
    session.audio(frame, 2);
    await sleep(1); // the stand-in model answers
  }
  const waited = !sent.some((m) => m.type === 'file');
  session.flush();
  await sleep(20);
  const file = sent.find((m) => m.type === 'file' && m.kind === 'text');
  const txt = file ? fs.readFileSync(path.resolve(file.path), 'utf8') : '';
  session.close();
  fs.rmSync(out, { recursive: true, force: true });
  return { lines: sent.filter((m) => m.type === 'final' && m.text).length, waited, txt };
}
const [atStop, goingOn] = [await afterCough(3.6), await afterCough(6)];
t.check('UNIT-SESS-40', 'a line that waits for an earlier sentence on another mic, which then comes to nothing (a cough): it is in the .txt as soon as that is known, at Stop or while the recording goes on',
  atStop.waited && !goingOn.waited && [atStop, goingOn].every((r) => r.lines === 1 && /una scurtă la al doilea/.test(r.txt)),
  [atStop, goingOn].map((r, i) => `${i ? 'going on' : 'at Stop'}: ${r.lines} line(s) on the page, ${r.txt.split('\n').filter(Boolean).length} in the .txt${r.waited === !i ? '' : i ? ', only after Stop' : ' (it did not wait)'}`).join('; '));

// ---------- the page and the .txt in one order (#50; loudness detector, stand-in model) ----------
// Mic 1 talks for 5.5 s with one short dip, longer than the longest sentence (5 s here): the session cuts it at the
// dip, 3 s back, and the rest gets its id only then. Mic 2 started a short sentence after the dip but before the cut,
// so it has the smaller id and the later start. The page (web/order.ts, the rule app.ts places lines with) and the
// .txt must both put mic 1's rest first. Before the fix the page sorted by id: mic 2's line came first.
async function splitOrder() {
  const sent: any[] = [];
  const out = scratch('order50');
  const conf = { ...structuredClone(config), transcriptsDir: out, vad: { ...config.vad, engine: 'energy', maxSegmentSec: 5 } };
  // No word in common: a line that shares words with one on the other mic at the same time is dropped as heard twice.
  const said = (sec) => (sec < 1.5 ? 'cifrele sunt bune' : sec < 3 ? 'vreau să subliniez' : 'că toate rezultatele contează');
  const stub = { supportsPrompt: false, avgMs: 10, tryTranscribe: () => null, transcribe: async (samples) => ({ text: said(samples.length / SR), model: 'stub', ms: 1 }) };
  const session = new Session({ send: (m) => sent.push(m), transcriber: stub, config: conf });
  const dip = (sec) => Float32Array.from({ length: Math.round(sec * SR) }, (_, i) => 0.0001 * Math.sin(i * 1.7));
  const mics = [concat(quiet(1), loud(2), dip(0.3), loud(3.2), quiet(3.5)), concat(quiet(4), loud(0.8), quiet(5.2))];
  for (let i = 0; i < mics[0].length; i += 1600) {
    const frame = new Float32Array(3200);
    mics.forEach((m, mic) => frame.set(m.subarray(i, i + 1600), mic * 1600));
    session.audio(frame, 2);
  }
  session.flush();
  await sleep(300);
  session.close();
  const finals = sent.filter((m) => m.type === 'final' && m.text);
  const file = sent.find((m) => m.type === 'file' && m.kind === 'text');
  const txt = file ? fs.readFileSync(path.resolve(file.path), 'utf8') : '';
  fs.rmSync(out, { recursive: true, force: true });
  const line = (f) => `[${fmtTime(f.start)}] Mic ${f.mic + 1}: ${f.text}\n`;
  const lines = (sort) => [...finals].sort(sort).map(line).join('');
  return {
    finals: finals.map((f) => `#${f.id} mic ${f.mic + 1} ${f.start.toFixed(2)}–${f.end.toFixed(2)} s`).join(', '),
    page: lines(spokenOrder), // what the page shows and downloads
    txt,
    byStart: lines((a, b) => a.start - b.start),
    byId: lines((a, b) => a.id - b.id), // the page before the fix
  };
}
const sp = await splitOrder();
t.check('UNIT-ORDER-01', 'a sentence too long for the model is cut 3 s back, after mic 2 started a short one: the page\'s order and the .txt both put the rest of mic 1\'s sentence first, in speaking order (by id, the page\'s order before the fix, mic 2 came first)',
  sp.page === sp.txt && sp.txt === sp.byStart && sp.byId !== sp.byStart,
  `${sp.finals}; page ${sp.page === sp.byStart ? 'in speaking order' : JSON.stringify(sp.page)}; .txt ${sp.txt === sp.byStart ? 'in speaking order' : JSON.stringify(sp.txt)}; by id ${sp.byId === sp.byStart ? 'the same (the case did not happen)' : 'another order'}`);
const rule = [
  { connection: 1, start: 0.5, id: 1 }, // a later connection: ids and, when it could not carry on, times restart
  { connection: 0, start: 3.8, id: 2 },
  { connection: 0, start: 3.3, id: 3 }, // started earlier, id given later
  { connection: 0, start: 3.8, id: 4 }, // the same moment as #2
  { start: 0.8, id: 5 }, // the .txt's lines have no connection: the first
].sort(spokenOrder).map((l) => `${l.connection ?? '-'}:${l.id}`).join(' ');
t.check('UNIT-ORDER-02', 'the order rule (web/order.ts): by connection, then by start, then by id', rule === '-:5 0:3 0:2 0:4 1:1', rule);

// ---------- recordings that start in the same second (#2; loudness detector: deterministic) ----------
// File names have whole seconds. Two tabs, or the desktop app and `npm start` (they share transcripts/), can start
// in the same second; so can a Clear, and the clock going back an hour when summer time ends.
/**
 * A recording with Save audio on in the transcripts folder `out`: mic 1 says one sentence, transcribed as `said`;
 * mic 2 hears only its noise. `sign` -1 inverts the audio, so two recordings never send the same samples.
 */
function recording(out, said, { sign = 1, mics = 2 } = {}) {
  const sent: any[] = [];
  const conf = { ...structuredClone(config), transcriptsDir: out, vad: { ...config.vad, engine: 'energy' } };
  const stub = { supportsPrompt: false, avgMs: 10, tryTranscribe: () => null, transcribe: async () => ({ text: said, model: 'stub', ms: 1 }) };
  const session = new Session({ send: (m) => sent.push(m), transcriber: stub, config: conf });
  session.setOptions({ saveAudio: true });
  const audio = [concat(quiet(1.5), loud(1.5), quiet(1.5)), quiet(4.5)].slice(0, mics).map((a) => a.map((s) => sign * s));
  return {
    session,
    said,
    chunks: audio[0].length / 1600,
    /** Send 100 ms of every mic, as the page does. */
    send(c) {
      const frame = new Float32Array(mics * 1600);
      audio.forEach((a, mic) => frame.set(a.subarray(c * 1600, (c + 1) * 1600), mic * 1600));
      session.audio(frame, mics);
    },
    /** What `mic` sent in chunks from..to, as the WAV it must be. */
    wav: (mic, from = 0, to = Infinity) => encodeWav(audio[mic].subarray(from * 1600, to * 1600)),
    files: (kind) => sent.filter((m) => m.type === 'file' && m.kind === kind).map((m) => path.resolve(m.path)),
    errors: () => sent.filter((m) => m.type === 'error').map((m) => m.message),
    async stop() {
      session.flush();
      await sleep(50);
      session.close();
    },
  };
}
const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0));
const names = (files) => files.map((f) => path.basename(f)).join(', ');
/** What is wrong with a recording's files: errors, WAVs not holding `wavs` (in the order opened), a .txt not holding its one line. */
function wrongFiles(r, wavs) {
  const audio = r.files('audio');
  const text = r.files('text');
  const lines = text.flatMap((f) => read(f).toString().split('\n').filter(Boolean));
  return [
    ...r.errors(),
    ...(audio.length === wavs.length ? audio.filter((f, i) => !read(f).equals(wavs[i])).map((f) => `${path.basename(f)} does not hold its audio`) : [`${audio.length} WAVs, not ${wavs.length}`]),
    ...(text.length === 1 && lines.length === 1 && lines[0].includes(r.said) ? [] : [`${text.length} .txt with ${JSON.stringify(lines)}`]),
  ];
}
/** Wait, if needed, until a new second has started, so the steps that follow happen within one second. */
const sameSecond = async () => Date.now() % 1000 > 800 && sleep(1005 - (Date.now() % 1000));

// Two recordings start in the same second, then stream at once.
let out = scratch('same-second');
await sameSecond();
const first = recording(out, 'prima înregistrare aici');
const second = recording(out, 'a doua înregistrare acolo', { sign: -1 });
for (let c = 0; c < first.chunks; c++) [first, second].forEach((r) => r.send(c));
await Promise.all([first.stop(), second.stop()]);
const filesOf = (r) => [...r.files('text'), ...r.files('audio')];
const sharedFiles = filesOf(first).filter((f) => filesOf(second).includes(f));
let wrong = [first, second].flatMap((r) => wrongFiles(r, [r.wav(0), r.wav(1)]));
const base = (r) => path.basename(r.files('text')[0] ?? '', '.txt');
t.check('UNIT-SESS-09', 'two recordings started in the same second get their own .txt and WAVs (<stamp>, <stamp>-2), each with only its own lines and audio',
  !sharedFiles.length && !wrong.length && base(second) === `${base(first)}-2`,
  sharedFiles.length ? `both write to ${names(sharedFiles)}` : [`${names(filesOf(first))} | ${names(filesOf(second))}`, ...wrong].join('; '));
fs.rmSync(out, { recursive: true, force: true });

// Clear in the same second the recording started: the new transcript must not reopen the first one's files.
out = scratch('clear-same-second');
await sameSecond();
const cleared = recording(out, 'după ce am golit');
cleared.send(0);
cleared.session.reset(); // Clear
for (let c = 1; c < cleared.chunks; c++) cleared.send(c);
await cleared.stop();
wrong = wrongFiles(cleared, [cleared.wav(0, 0, 1), cleared.wav(1, 0, 1), cleared.wav(0, 1), cleared.wav(1, 1)]); // mic 1, mic 2 before Clear, then after
t.check('UNIT-SESS-10', 'Clear in the same second the recording started: new files, the first transcript\'s WAVs keep their audio',
  !wrong.length, [names(filesOf(cleared)), ...wrong].join('; '));
fs.rmSync(out, { recursive: true, force: true });

// The page names the transcript's file (found by the tester, 2026-12-24: the desktop app showed "../../../../Users/…").
{
  const mac = { home: '/Users/ana', system: 'darwin' };
  const windows = { home: 'C:\\Users\\Ana', system: 'win32' };
  const shown = [
    shownPath('/srv/app/transcripts/a.txt', { cwd: '/srv/app', home: '/home/ana', system: 'linux' }),
    shownPath('/Users/ana/Documents/Live Transcriber/a.txt', { ...mac, cwd: '/Applications/Live Transcriber.app/Contents' }),
    shownPath('/Users/ana/Documents/Live Transcriber/a.txt', { ...mac, cwd: '/' }),
    shownPath('/Volumes/Stick/a.txt', { ...mac, cwd: '/' }),
    shownPath('C:\\Users\\Ana\\Documents\\a.txt', { ...windows, cwd: 'C:\\Program Files\\Live Transcriber' }),
    shownPath('D:\\Meetings\\a.txt', { ...windows, cwd: 'C:\\Program Files\\Live Transcriber' }),
  ];
  t.check('UNIT-SESS-41', 'the path the page shows for a transcript: from the server\'s folder when it is in there; else whole, with ~ for the person\'s own folder (not on Windows); never one that starts with ..',
    JSON.stringify(shown) === JSON.stringify(['transcripts/a.txt', '~/Documents/Live Transcriber/a.txt', '~/Documents/Live Transcriber/a.txt', '/Volumes/Stick/a.txt', 'C:\\Users\\Ana\\Documents\\a.txt', 'D:\\Meetings\\a.txt']), shown.join(' | '));
}

// Audio of an earlier recording with the same name and no .txt (Save audio on, nothing said; the clock put back an
// hour since, at the end of summer time): it must not be overwritten.
out = scratch('earlier');
await sameSecond();
const stamp = fileStamp(new Date());
const earlier = encodeWav(loud(1));
fs.writeFileSync(path.join(out, `${stamp}.wav`), earlier);
const later = recording(out, 'o înregistrare nouă', { mics: 1 });
for (let c = 0; c < later.chunks; c++) later.send(c);
await later.stop();
wrong = wrongFiles(later, [later.wav(0)]);
const untouched = read(path.join(out, `${stamp}.wav`)).equals(earlier) && !fs.existsSync(path.join(out, `${stamp}.txt`));
t.check('UNIT-SESS-11', 'an earlier recording\'s audio with the same name is left as it was; the new one gets <stamp>-2',
  untouched && !wrong.length && base(later) === `${stamp}-2`,
  [`${stamp}.wav ${untouched ? 'untouched' : 'changed, or given a .txt'}; new: ${names(filesOf(later))}`, ...wrong].join('; '));
fs.rmSync(out, { recursive: true, force: true });

// ---------- the ElevenLabs cloud model, against a stand-in (never the real service, TESTING.md §2) ----------
// Seeded noise makes every 512-sample frame different, so the stand-in's audio can be found in what was streamed.
let seed = 11;
const noisy = (x) => x.map((v) => v + 0.0003 * (((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1));
const pcm16 = (x: Float32Array) => Int16Array.from(x, (v) => Math.round(Math.max(-1, Math.min(1, v)) * 32767));
/** Where a connection's audio is in the input: [from, to) in samples, or null when it is not one piece of it. */
function piece(input, audio) {
  for (let at = 0; audio.length && at + audio.length <= input.length; at += 512) {
    if (audio.every((v, i) => v === input[at + i])) return [at, at + audio.length];
  }
  return null;
}
/**
 * One mic on the ElevenLabs model through the real Transcriber and Session (loudness detector), streamed in 100 ms
 * chunks; after each chunk the stand-in answers what was committed. close: end with session.close() and drain().
 */
async function cloud(audio, fakeOptions = {}, { close = false } = {}) {
  const fake = await fakeElevenLabs(fakeOptions);
  const keep = { ...config.elevenlabs };
  Object.assign(config.elevenlabs, { apiKey: 'test-key', baseUrl: fake.url }); // models.ts looks for the key here
  const out = scratch('cloud');
  const conf = { ...structuredClone(config), transcriptsDir: out, vad: { ...config.vad, engine: 'energy' } };
  const transcriber = new Transcriber(conf);
  await transcriber.select('elevenlabs-scribe-v2');
  const sent: any[] = [];
  const session = new Session({ send: (m) => sent.push(m), transcriber, config: conf });
  for (let i = 0; i < audio.length; i += 1600) {
    session.audio(audio.subarray(i, i + 1600));
    await sleep(1);
    for (let n = 0; transcriber.pending && n < 1000; n++) await sleep(1);
  }
  if (close) session.close();
  else session.flush();
  await transcriber.drain(5000);
  await sleep(50);
  const text = fs.readdirSync(out).filter((f) => f.endsWith('.txt')).map((f) => fs.readFileSync(path.join(out, f), 'utf8')).join('');
  session.close();
  await transcriber.shutdown();
  await fake.close();
  Object.assign(config.elevenlabs, keep);
  fs.rmSync(out, { recursive: true, force: true });
  const input = pcm16(audio);
  const sentences = fake.connections.filter((c) => c.audio.length);
  return {
    state: transcriber.state,
    fake,
    text,
    probe: fake.connections[0],
    sentences,
    pieces: sentences.map((c) => piece(input, c.audio)),
    finals: sent.filter((m) => m.type === 'final' && m.text),
    partials: sent.filter((m) => m.type === 'partial'),
    errors: sent.filter((m) => m.type === 'error').map((m) => m.message),
  };
}
const secs = (n) => `${(n / SR).toFixed(2)} s`;
const span = (p) => (p ? `${secs(p[0])}–${secs(p[1])}` : 'not a piece of the input');
const apart = (pieces) => pieces.every((p, i) => p && (i === 0 || p[0] >= pieces[i - 1][1]));

let c = await cloud(noisy(concat(quiet(1), loud(2.5), quiet(1.5), loud(2), quiet(1.5))));
const q = c.probe?.query ?? {};
t.check('UNIT-CLOUD-01', 'choosing the model starts one ElevenLabs session to check the key, with the realtime settings, and sends it no audio',
  c.state === 'ready' && c.probe.key === 'test-key' && q.model_id === 'scribe_v2_realtime' && q.audio_format === 'pcm_16000' && q.commit_strategy === 'manual' && q.language_code === 'ro'
    && c.probe.audio.length === 0 && c.probe.closed,
  `${c.state}; ${JSON.stringify(q)}; ${c.probe?.audio.length} samples`);
const keyFake = await fakeElevenLabs();
const keep = config.elevenlabs.apiKey;
config.elevenlabs.apiKey = 'wrong-key';
const wrongKey = new Transcriber({ ...structuredClone(config), elevenlabs: { apiKey: 'wrong-key', baseUrl: keyFake.url } });
const logError = console.error;
console.error = () => {}; // the transcriber logs the error with ✖, which reads like a failed test in the run's output
await wrongKey.select('elevenlabs-scribe-v2');
console.error = logError;
config.elevenlabs.apiKey = keep;
await keyFake.close();
t.check('UNIT-CLOUD-01', 'a wrong key: the model is in error, saying ElevenLabs refused the key and where it goes',
  wrongKey.state === 'error' && /Invalid API key/.test(wrongKey.message) && /\.env\.local/.test(wrongKey.message), wrongKey.message);

// ---------- a model that keeps crashing ----------
// A stand-in engine behind the real Transcriber (retryMs shortened from 30 s): crashed 4 times in quick succession,
// then its reloads fail once and work after that.
{
  const keepKey = config.elevenlabs.apiKey;
  config.elevenlabs.apiKey = 'stand-in'; // makes the cloud model count as installed; the engine is the stand-in below
  let crash = null as (() => void) | null; // set when the stand-in loads
  let loads = 0;
  let failLoads = 0;
  class Flaky extends Transcriber {
    createEngine(model, onCrash) {
      return {
        load: async () => {
          loads++;
          if (failLoads > 0 && failLoads--) throw new Error('stand-in load failed');
          crash = () => onCrash('stand-in crashed.');
        },
        unload: async () => {},
        kill: () => {},
        transcribe: async () => ({ text: 'merge' }),
      };
    }
  }
  const tr = new Flaky(structuredClone(config));
  tr.retryMs = 300;
  const states: string[] = [];
  tr.on('state', (s) => states.push(s.state));
  const logError = console.error;
  console.error = () => {};
  try {
    await tr.select('elevenlabs-scribe-v2');
    for (let k = 0; k < 3; k++) { (crash as () => void)(); await tr.queue; }
    const restarted = tr.state === 'ready' && loads === 4;
    failLoads = 1;
    (crash as () => void)();
    const gaveUp = { state: tr.state, message: tr.message, loads };
    states.length = 0;
    await sleep(450); // first retry: its load fails
    const afterFailed = { state: tr.state, loads, states: [...states] };
    await sleep(300); // second retry: it loads
    await tr.queue;
    const text = tr.state === 'ready' ? (await tr.transcribe(new Float32Array(SR))).text : null;
    t.check('UNIT-ENG-01', 'a model that crashes 4 times in quick succession: 3 quick restarts, then an error saying it retries every 30 s',
      restarted && gaveUp.state === 'error' && /stand-in crashed\. Retrying every 0 s/.test(gaveUp.message),
      `${gaveUp.loads} loads; ${gaveUp.state}: ${gaveUp.message}`);
    t.check('UNIT-ENG-01', 'after giving up it is tried again on its own; a failed retry keeps the error shown (no "loading"), the next one brings it back',
      afterFailed.state === 'error' && afterFailed.loads === 5 && afterFailed.states.every((s) => s === 'error') && loads === 6 && tr.state === 'ready' && text === 'merge',
      `after the 1st retry ${afterFailed.state} (${afterFailed.states.join(', ') || 'no state change'}); after the 2nd ${tr.state}, ${loads} loads, text ${text}`);
    (crash as () => void)(); // within a minute of the last crashes: gives up straight away
    const before = loads;
    tr.kill();
    await sleep(450);
    t.check('UNIT-ENG-01', 'closing the app stops the retries', tr.state === 'error' && loads === before, `${loads - before} loads after kill()`);
  } finally {
    console.error = logError;
    tr.kill();
    config.elevenlabs.apiKey = keepKey;
  }
}

// ---------- a model per mic (lib/model-pool.ts): one copy of each model a mic uses ----------
// Stand-in transcribers: select() "loads" a model at once, with an engine that answers with the model's id, slowly
// when `slowMs` is set, and counts its unloads.
{
  const sizes: Record<string, string> = { a: '1.1 GB', b: '740 MB', c: '2.5 GB', cloud: 'cloud' };
  const selects: string[] = [];
  const unloads: string[] = [];
  let slowMs = 0;
  class Stand extends Transcriber {
    select(id: string): Promise<void> | undefined {
      selects.push(id);
      const model = { id, label: id, size: sizes[id], cloud: id === 'cloud' } as unknown as Model;
      this.model = model;
      this.loaded = model;
      this.engine = {
        load: async () => {},
        unload: async () => { unloads.push(id); },
        kill: () => {},
        transcribe: async () => { if (slowMs) await sleep(slowMs); return { text: id }; },
      } as any;
      this.state = 'ready';
      this.message = `${id} ready`;
      this.emit('state', this.status());
      return Promise.resolve();
    }
  }
  const room = new Stand(structuredClone(config));
  room.select('a');
  selects.length = 0;
  const pool = new ModelPool(room, () => new Stand(structuredClone(config)));
  let states = 0;
  pool.on('state', () => states++);

  // UNIT-POOL-01: mics on the room's model, on one other model (two mics), and none: one more copy, shared.
  pool.use([null, 'b', 'b', 'a']);
  const shared = pool.for('b') === pool.for('b') && pool.for('b') !== room && pool.for('a') === room && pool.for(null) === room;
  const loaded1 = pool.loaded().join();
  const status = pool.status('b');
  t.check('UNIT-POOL-01', 'four mics on the room\'s model (two ways of saying it) and on one other model twice: that model is loaded once, both its mics share it, the room\'s model serves the rest',
    shared && selects.join() === 'b' && loaded1 === 'a,b' && status.model === 'b' && status.state === 'ready' && pool.inUse.length === 2,
    `loads ${selects.join(', ')}; loaded ${loaded1}; mic on b: ${status.state} ${status.model}`);

  // UNIT-POOL-02: a model no mic uses any more finishes the sentence it is working on, then unloads.
  slowMs = 150;
  const b = pool.for('b');
  const sentence = b.transcribe(new Float32Array(SR));
  pool.use([null, null]);
  const whileWorking = { unloads: [...unloads], forB: pool.for('b') === room, all: pool.all.length };
  const text = (await sentence).text;
  await sleep(50);
  slowMs = 0;
  t.check('UNIT-POOL-02', 'no mic uses b any more while it transcribes a sentence: its mics go to the room\'s model at once, b finishes the sentence, then unloads, once',
    whileWorking.unloads.length === 0 && whileWorking.forB && whileWorking.all === 2 && text === 'b' && unloads.join() === 'b' && pool.all.length === 1 && b.closed,
    `while working: ${whileWorking.unloads.length} unloads, ${whileWorking.all} transcribers; text ${text}; then unloads ${unloads.join(', ')}, ${pool.all.length} left`);

  // UNIT-POOL-03: a model let go of and wanted again before it unloaded is kept, not loaded twice.
  selects.length = 0;
  unloads.length = 0;
  pool.use(['c']);
  const c = pool.for('c');
  slowMs = 100;
  const pending = c.transcribe(new Float32Array(SR));
  pool.use([null]);
  pool.use(['c']);
  await pending;
  await sleep(50);
  slowMs = 0;
  t.check('UNIT-POOL-03', 'c let go of and chosen again while it still works: the same copy is kept, loaded once and never unloaded',
    pool.for('c') === c && selects.join() === 'c' && unloads.length === 0 && !c.closed,
    `loads ${selects.join(', ')}; unloads ${unloads.join(', ') || 'none'}; same copy ${pool.for('c') === c}`);

  // UNIT-POOL-04: the room's model becomes the one a mic had its own copy of: that copy is let go of.
  room.select('c');
  pool.use(['c', null]);
  await sleep(50);
  t.check('UNIT-POOL-04', 'the model menu picks c, which a mic had its own copy of: the mic uses the room\'s c and its copy unloads',
    pool.for('c') === room && unloads.join() === 'c' && pool.all.length === 1 && pool.loaded().join() === 'c',
    `mic on c → ${pool.for('c') === room ? 'the room\'s' : 'its own copy'}; unloads ${unloads.join(', ')}; loaded ${pool.loaded().join()}`);

  // UNIT-POOL-05: the memory warning. Sizes on disk stand for memory; the cloud model takes none.
  room.select('a');
  pool.use([null]);
  const one = pool.memory(16384);
  pool.use(['b']);
  const two = pool.memory(16384);
  const small = pool.memory(3000);
  pool.use(['cloud']);
  const withCloud = pool.memory(16384);
  pool.use([null]);
  await sleep(20);
  t.check('UNIT-POOL-05', 'sizes: 1.1 GB, 740 MB, the cloud and macOS\'s own (none); one model: no warning; two on a 16 GB computer: they share it, each slower; on 3 GB: they may not fit; a local model and the cloud: no warning',
    sizeMb({ size: '1.1 GB' }) === 1126 && sizeMb({ size: '740 MB' }) === 740 && sizeMb({ size: 'cloud', cloud: true }) === 0 && sizeMb({ size: '~ macOS' }) === 0
      && one.warning === null && one.needMb === 1126 && /^2 models run at the same time/.test(two.warning ?? '') && two.needMb === 1866
      && /may not fit/.test(small.warning ?? '') && withCloud.warning === null && withCloud.needMb === 1126 && states > 0,
    `one: ${one.needMb} MB, ${one.warning}; two: ${two.needMb} MB, ${two.warning}; on 3 GB: ${small.warning}; with the cloud: ${withCloud.warning}`);

  // UNIT-POOL-06: a mic's model that could not start (not downloaded) still names it; a shutdown reaches every model.
  class NotHere extends Stand {
    select(id: string) {
      if (id !== 'd') return super.select(id);
      selects.push(id);
      this.state = 'error';
      this.message = 'd is not downloaded yet';
      this.emit('state', this.status());
      return undefined;
    }
  }
  const pool2 = new ModelPool(room, () => new NotHere(structuredClone(config)));
  pool2.use(['d', 'b']);
  const missing = pool2.status('d');
  let killed = 0;
  for (const tr of pool2.all) tr.kill = () => { killed++; };
  pool2.kill();
  const ended = await pool2.loadEnded(100);
  t.check('UNIT-POOL-06', 'a mic\'s model that is not downloaded: its mic says so and names the model; a shutdown stops all three models (the room\'s and two mics\' own)',
    missing.state === 'error' && missing.model === 'd' && /not downloaded/.test(missing.message) && killed === 3 && ended,
    `mic on d: ${missing.state} ${missing.model}: ${missing.message}; ${killed} stopped`);
}

// ---------- a sentence the model goes away under is sent again (#45) ----------
// A stand-in model process (Node, an HTTP server like whisper-server) killed with SIGKILL while it transcribes the
// first of three sentences: before the fix the first failed with "fetch failed" and the two queued behind it with
// "Loading …" (or "fetch failed" too). Each answer names the process that gave it and the sentence's length.
{
  const keepKey = config.elevenlabs.apiKey;
  config.elevenlabs.apiKey = 'stand-in'; // makes the cloud model count as installed; the engine is the stand-in below
  const script = path.join(dir, 'fake-model-process.mjs');
  fs.writeFileSync(script, `import http from 'node:http';
http.createServer((req, res) => {
  if (req.url === '/health') return res.end(JSON.stringify({ status: 'ok' }));
  let bytes = 0;
  req.on('data', (chunk) => (bytes += chunk.length));
  req.on('end', () => setTimeout(() => res.end(JSON.stringify({ text: process.pid + ' ' + bytes / 4 })), 200));
}).listen(Number(process.argv[2]), '127.0.0.1');
`);
  class FakeModelProcess extends SidecarEngine {
    command(port) {
      return { name: 'fake-model', bin: process.execPath, args: [script, String(port)], missing: 'fake program missing' };
    }

    async transcribe(samples) {
      const res = await this.post('/inference', { body: Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength) });
      return { text: JSON.parse(res.text).text };
    }
  }
  const engines: any[] = [];
  class Restarting extends Transcriber {
    createEngine(model, onCrash) {
      const engine = new FakeModelProcess({ onCrash });
      engines.push(engine);
      return engine;
    }
  }
  const tr = new Restarting(structuredClone(config));
  const logError = console.error;
  console.error = () => {};
  try {
    await tr.select('elevenlabs-scribe-v2');
    const first = engines[0].child?.pid;
    const sentences = [1, 2, 3].map((k) => tr.transcribe(new Float32Array(k * 1000)));
    await sleep(80); // the first sentence is on the model, the other two wait behind it
    process.kill(first, 'SIGKILL');
    const results = await Promise.allSettled(sentences);
    const texts = results.map((x) => (x.status === 'fulfilled' ? x.value.text : `failed: ${x.reason.message}`));
    const second = engines[1]?.child?.pid;
    t.check('UNIT-ENG-02', 'the model process killed mid-sentence, two sentences waiting: it is restarted and all three are transcribed by the new process, none fails',
      engines.length === 2 && tr.state === 'ready' && second && second !== first && texts.join() === [1000, 2000, 3000].map((n) => `${second} ${n}`).join() && tr.pending === 0,
      `${engines.length} processes started (killed ${first}, then ${second}); ${tr.state}; ${texts.join(' | ')}`);
  } finally {
    console.error = logError;
    await tr.shutdown();
    config.elevenlabs.apiKey = keepKey;
  }
}

// A switch with sentences waiting for the model (stand-in engines, 100 ms a sentence; a second stand-in model in the
// list): before the fix the waiting sentences failed with "Loading …". Then the old model's process dies while the
// switch waits for it: its sentences go to the new model. A sentence the model itself fails on is not sent again.
{
  const keepKey = config.elevenlabs.apiKey;
  config.elevenlabs.apiKey = 'stand-in';
  const standIn: Model = { id: 'stand-in-model', label: 'Stand-in model', tier: 'other', reason: 'a stand-in', engine: 'elevenlabs', size: 'cloud', notes: 'a stand-in', cloud: true, elevenlabs: { modelId: 'stand-in' } };
  MODELS.push(standIn);
  const log: string[] = [];
  let crash = false;
  class Switching extends Transcriber {
    createEngine(model, onCrash) {
      const name = model === standIn ? 'B' : 'A';
      return {
        load: async () => { log.push(`load ${name}`); await sleep(50); },
        unload: async () => { log.push(`unload ${name}`); },
        kill: () => {},
        transcribe: async (samples) => {
          await sleep(100);
          log.push(`${name}${samples.length}`);
          if (crash && name === 'A') {
            crash = false;
            onCrash('stand-in crashed.'); // as a model process does: the crash is reported, then the request fails
            throw new Error('fetch failed');
          }
          if (samples.length === 9) throw new Error('stand-in: this audio cannot be read');
          return { text: `${name}${samples.length}` };
        },
      };
    }
  }
  const run = async (crashing, only?: string) => {
    log.length = 0;
    const tr = new Switching(structuredClone(config));
    await tr.select('elevenlabs-scribe-v2');
    const queued = [1, 2, 3].map((k) => tr.transcribe(new Float32Array(k), only ? { only } : {}));
    await sleep(20); // the first is on model A, the other two wait behind it
    crash = crashing;
    tr.select(standIn.id);
    const later = [4, 5, 9].map((k) => tr.transcribe(new Float32Array(k)));
    const results = await Promise.allSettled([...queued, ...later]);
    const out = results.map((x) => (x.status === 'fulfilled' ? `${x.value.text} (${x.value.model === standIn.id ? 'B' : 'A'})` : `failed: ${x.reason.message}`));
    await tr.shutdown();
    return { out, log: [...log], state: tr.state, pending: tr.pending };
  };
  const logError = console.error;
  console.error = () => {};
  try {
    const sw = await run(false);
    t.check('UNIT-ENG-03', 'a switch with two sentences waiting: the old model transcribes the sentences queued before it, the new one those after it; none fails',
      sw.out.slice(0, 5).join() === 'A1 (A),A2 (A),A3 (A),B4 (B),B5 (B)' && sw.log.slice(0, 7).join() === 'load A,A1,A2,A3,unload A,load B,B4' && sw.state === 'ready',
      `${sw.out.slice(0, 5).join(', ')}; ${sw.log.join(', ')}`);
    t.check('UNIT-ENG-03', 'a sentence the model itself fails on is not sent again: one try, its own error',
      sw.out[5] === 'failed: stand-in: this audio cannot be read' && sw.log.filter((x) => x === 'B9').length === 1 && sw.pending === 0,
      `${sw.out[5]}; tried ${sw.log.filter((x) => x === 'B9').length} time(s)`);
    const died = await run(true);
    t.check('UNIT-ENG-03', 'the old model\'s process dies during a switch: its sentence and the two waiting go to the new model, which is not reloaded; none fails',
      died.out.slice(0, 5).join() === 'B1 (B),B2 (B),B3 (B),B4 (B),B5 (B)' && died.log.filter((x) => x.startsWith('load')).join() === 'load A,load B' && died.state === 'ready',
      `${died.out.slice(0, 5).join(', ')}; ${died.log.join(', ')}`);
    // The same, the three first sentences pinned to model A (`only`, as a calibration's analysis sends them; review of #98).
    const pinned = await run(true, 'elevenlabs-scribe-v2');
    const pinnedOk = await run(false, 'elevenlabs-scribe-v2');
    t.check('UNIT-ENG-06', 'a sentence pinned to its model (only): when the model\'s process dies during a switch, the pinned sentence it was writing and the two waiting fail (otherModel) and none of them reaches the new model; the sentences after the switch still go to it; with no crash the pinned ones are written by their own model as before',
      pinned.out.slice(0, 3).every((x) => /^failed: Only elevenlabs-scribe-v2 may write this sentence/.test(x)) && !pinned.log.some((x) => /^B[123]$/.test(x)) && pinned.out.slice(3, 5).join() === 'B4 (B),B5 (B)'
        && pinnedOk.out.slice(0, 5).join() === 'A1 (A),A2 (A),A3 (A),B4 (B),B5 (B)' && pinned.pending === 0,
      `crash: ${pinned.out.slice(0, 5).join(', ')}; ${pinned.log.join(', ')}; no crash: ${pinnedOk.out.slice(0, 5).join(', ')}`);
  } finally {
    console.error = logError;
    MODELS.splice(MODELS.indexOf(standIn), 1);
    config.elevenlabs.apiKey = keepKey;
  }
}

// ---------- stopping while a model loads (#62) ----------
// The server is stopped 50 ms into a 300 ms load that cannot be interrupted (as transcribe.cpp's, in the server's own
// process). Before the fix kill() reached only a loaded engine, so the one loading was never told, nothing said a load
// was in progress, and a crash report or a model picked after kill() loaded a model again.
{
  const keepKey = config.elevenlabs.apiKey;
  config.elevenlabs.apiKey = 'stand-in';
  const other: Model = { id: 'stand-in-model-2', label: 'Stand-in model 2', tier: 'other', reason: 'a stand-in', engine: 'elevenlabs', size: 'cloud', notes: 'a stand-in', cloud: true, elevenlabs: { modelId: 'stand-in' } };
  MODELS.push(other);
  const log: string[] = [];
  let onCrashOf: OnCrash | null = null;
  class SlowLoad extends Transcriber {
    createEngine(model, onCrash) {
      onCrashOf = onCrash;
      const n = log.filter((x) => x.startsWith('load ')).length + 1;
      return {
        load: async () => { log.push(`load ${n}`); await sleep(300); log.push(`loaded ${n}`); },
        unload: async () => { log.push(`unload ${n}`); },
        kill: () => { log.push(`kill ${n}`); },
        transcribe: async () => ({ text: 'merge' }),
      };
    }
  }
  const tr = new SlowLoad(structuredClone(config));
  const logError = console.error;
  console.error = () => {};
  try {
    const selected = tr.select('elevenlabs-scribe-v2');
    await sleep(50);
    const during = Boolean(tr.loading);
    tr.kill();
    const early = await tr.loadEnded(50); // 100 ms into the load: not over yet
    const t0 = Date.now();
    const ended = await tr.loadEnded(2000);
    const waited = Date.now() - t0;
    await selected;
    t.check('UNIT-ENG-04', 'kill() while a model loads: the engine being loaded is killed too, loadEnded() waits for its load, and the model it loaded is unloaded, never ready',
      during && early === false && ended && waited >= 150 && waited < 1000 && !tr.loading && log.join() === 'load 1,kill 1,loaded 1,unload 1' && !tr.engine && tr.state !== 'ready',
      `loading during the load: ${during}; loadEnded ${early} after 50 ms, then ${ended} after ${waited} ms more; ${log.join(', ')}; ${tr.state}`);
    log.length = 0;
    tr.select(other.id);
    (onCrashOf as unknown as OnCrash)('stand-in crashed.');
    await sleep(400);
    t.check('UNIT-ENG-04', 'after kill() nothing is loaded again: not a model picked on the page, not a restart after a crash report',
      !log.length && tr.model?.id === 'elevenlabs-scribe-v2' && !tr.loading, log.join(', ') || 'no load');
  } finally {
    console.error = logError;
    MODELS.splice(MODELS.indexOf(other), 1);
    config.elevenlabs.apiKey = keepKey;
  }
}

// A model process still starting when the server stops (#62), a stand-in that never gets ready: before the fix it was not
// killed and went on running after the server. Now it is killed, which ends its load at once, and is not started again
// on the CPU; a transcribe.cpp load killed while the GPU attempt runs is not tried again on the CPU either, and one killed
// before it began never begins.
{
  const script = path.join(dir, 'fake-slow-start.mjs');
  fs.writeFileSync(script, 'setInterval(() => {}, 1000); // loads for ever: never answers /health\n');
  class Starting extends SidecarEngine {
    cpuFallback = true;
    commands: string[] = [];
    command(port, { cpu }) {
      this.commands.push(cpu ? 'cpu' : 'gpu');
      return { name: 'fake-slow', bin: process.execPath, args: [script, String(port)], missing: 'fake program missing' };
    }

    async transcribe() {
      return { text: '' }; // never ready, never asked
    }
  }
  const engines: Starting[] = [];
  class Stopping extends Transcriber {
    createEngine(model, onCrash) {
      const engine = new Starting({ onCrash });
      engines.push(engine);
      return engine;
    }
  }
  const keepKey = config.elevenlabs.apiKey;
  config.elevenlabs.apiKey = 'stand-in';
  const tr = new Stopping(structuredClone(config));
  const logError = console.error;
  console.error = () => {};
  try {
    const selected = tr.select('elevenlabs-scribe-v2');
    const t0 = Date.now();
    while (!engines[0]?.child?.pid && Date.now() - t0 < 5000) await sleep(20);
    await sleep(300); // its process runs, still loading
    const pid = engines[0]?.child?.pid;
    tr.kill();
    const t1 = Date.now();
    const ended = await tr.loadEnded(3000);
    const ms = Date.now() - t1;
    await selected;
    let gone = false;
    try {
      process.kill(pid as number, 0);
    } catch (err: any) {
      gone = err.code === 'ESRCH';
    }
    t.check('UNIT-ENG-05', 'kill() while a model process starts: the process is killed, its load ends at once, and it is not started again on the CPU',
      Boolean(pid) && ended && ms < 1000 && gone && engines.length === 1 && engines[0].commands.join() === 'gpu' && tr.state !== 'ready',
      `process ${pid} ${gone ? 'gone' : 'still running'}; load ended: ${ended}, ${ms} ms after kill(); started ${engines.map((e) => e.commands.join('+')).join(', ')}; ${tr.state}`);
    if (pid && !gone) process.kill(pid, 'SIGKILL');
  } finally {
    console.error = logError;
    config.elevenlabs.apiKey = keepKey;
  }
  const tries: string[] = [];
  const gpuFails = new TranscribeCppEngine({ modelPath: 'x.gguf', language: 'ro', load: async (file, opts) => { tries.push(opts.backend); await sleep(100); throw new Error('stand-in: Metal could not allocate'); } });
  const loading = gpuFails.load().then(() => 'loaded', (err) => err.message);
  await sleep(20);
  gpuFails.kill();
  const failed = await loading;
  const before = new TranscribeCppEngine({ modelPath: 'x.gguf', language: 'ro', load: async (file, opts) => { tries.push(`never ${opts.backend}`); throw new Error('stand-in: loaded'); } });
  before.kill();
  const skipped = await before.load().then(() => 'loaded', (err) => err.message);
  t.check('UNIT-ENG-05', 'transcribe.cpp killed while it loads: a GPU load that fails is not tried again on the CPU; killed before the load, the load never begins',
    tries.join() === 'auto' && failed === 'stand-in: Metal could not allocate' && /not loaded: the server is stopping/.test(skipped),
    `tried ${tries.join(', ')}; killed during the GPU load: ${failed}; killed before: ${skipped}`);
}

// ---------- transcribe.cpp streams a sentence while it is spoken (#109) ----------
{
  // A stand-in for a model transcribe.cpp streams (Nemotron unified): each feed adds a word, the last one half-written
  // (tentative) until the next feed.
  const asked: any[] = [];
  let sessions = 0;
  let resets = 0;
  let sessionDisposed = 0;
  let modelDisposed = 0;
  const streaming = {
    backend: 'Metal', device: { deviceType: 'gpu', name: 'Metal' }, capabilities: { languages: ['ro', 'en'], supportsStreaming: true },
    supports: () => false, accepts: (f: { kind: string }) => f.kind === 'parakeet_buffered', dispose: () => modelDisposed++,
    transcribe: async (_: Float32Array, options: object) => (asked.push(options), { text: 'Bună ziua.', words: [{ text: ' Bună', t1Ms: 400 }, { text: ' ziua.', t1Ms: 900 }] }),
    createSession: () => {
      sessions++;
      return {
        dispose: () => sessionDisposed++,
        stream: async (options: object) => {
          asked.push(options);
          let fed = 0;
          const words = ['Bună', 'ziua', 'tuturor.'];
          return {
            feed: async () => void fed++,
            finalize: async () => void (fed = words.length + 1),
            reset: () => void resets++,
            get text() {
              return { committed: ` ${words.slice(0, Math.max(0, fed - 1)).join(' ')}`, tentative: fed && fed <= words.length ? ` ${words[fed - 1].slice(0, 2)}` : '' };
            },
          };
        },
      };
    },
  };
  const engine = new TranscribeCppEngine({ modelPath: 'nemotron-labs-unified-asr-0.6b-Q8_0.gguf', language: 'ro', load: async () => streaming as any });
  await engine.load();
  const geometry = { leftMs: 5600, chunkMs: 160, rightMs: 400 };
  const s1 = await engine.openStream(geometry);
  const texts = [await s1.feed(new Float32Array(1600)), await s1.feed(new Float32Array(1600)), await s1.feed(new Float32Array(1600))];
  const whole = await s1.finish();
  s1.close();
  s1.close();
  const s2 = await engine.openStream(geometry);
  s2.close();
  const ends = await engine.wordEnds(new Float32Array(SR));
  const offline = new TranscribeCppEngine({ modelPath: 'canary-1b-v2-Q8_0.gguf', language: 'ro', load: async () => ({ ...streaming, capabilities: { languages: ['ro'] }, createSession: undefined }) as any });
  await offline.load();
  const refused = await offline.openStream(geometry).then(() => 'opened', (err) => err.message);
  await engine.unload();
  t.check('UNIT-ENG-09', 'a model transcribe.cpp streams (Nemotron unified, #109): told the language and the buffered geometry, append-only commits; each feed gives the committed and tentative text so far, finish() the whole; close() ends the stream once, the next stream reuses the session; unload() frees both; a model that cannot stream refuses',
    engine.device === 'GPU (Metal)' && JSON.stringify(asked[0]) === JSON.stringify({ language: 'ro', commitPolicy: 'stable_prefix', family: { kind: 'parakeet_buffered', ...geometry } })
      && texts.join('|') === 'Bu|Bună zi|Bună ziua tu' && whole === 'Bună ziua tuturor.' && resets === 2 && sessions === 1 && asked.length === 3
      && sessionDisposed === 1 && modelDisposed === 1 && !offline.canStream && /cannot stream/.test(refused),
    `options ${JSON.stringify(asked[0])}; texts ${texts.join(' | ')}; finished "${whole}"; ${resets} resets, ${sessions} session(s), disposed session ${sessionDisposed} model ${modelDisposed}; offline: ${refused}`);
  t.check('UNIT-ENG-09', 'the words of a whole sentence with when each ends, for the benchmark\'s delay per word: asked with the language and word times, in seconds, trimmed',
    JSON.stringify(asked[2]) === JSON.stringify({ language: 'ro', timestamps: 'word' }) && JSON.stringify(ends) === JSON.stringify([{ text: 'Bună', end: 0.4 }, { text: 'ziua.', end: 0.9 }]),
    `${JSON.stringify(asked[2])} → ${JSON.stringify(ends)}`);
}

// ---------- GPU first, CPU only as the fallback ----------
// Every local model that can use the GPU is on an engine that tries the GPU first (stand-ins for the GPU: none in tests).
{
  const GPU_ENGINES = ['transcribe.cpp', 'whisper.cpp', 'python-nemo', 'apple-speech'];
  const local = MODELS.filter((m) => !m.cloud);
  // sherpa-onnx has no GPU path (#60): its models are allowed, as long as they are never recommended and say so.
  const cpuOnly = local.filter((m) => !GPU_ENGINES.includes(m.engine));
  const unsaid = cpuOnly.filter((m) => m.engine !== 'sherpa-onnx' || m.tier !== 'other' || !/\bCPU\b/.test(m.reason));
  const parakeet = MODELS.find((m) => m.id === 'parakeet-tdt-0.6b-v3');
  t.check('UNIT-GPU-01', 'every local model runs on an engine that uses the GPU, except sherpa-onnx ones, which are in Other and say CPU in their reason; Parakeet TDT v3 keeps its id and is on transcribe.cpp',
    !unsaid.length && parakeet?.engine === 'transcribe.cpp' && /\.gguf$/.test(parakeet.file) && Boolean(parakeet.url?.endsWith(parakeet.file)),
    `${local.length} local models; CPU-only: ${cpuOnly.map((m) => `${m.id} (${m.engine})`).join(', ') || 'none'}${unsaid.length ? `; not allowed: ${unsaid.map((m) => m.id).join(', ')}` : ''}; Parakeet TDT v3 on ${parakeet?.engine}`);

  // transcribe.cpp: "auto" (the GPU) first; the CPU only when that load throws.
  const fakeModel = (backend, deviceType) => ({ backend, device: { deviceType, name: backend }, capabilities: { languages: ['ro'] }, supports: () => false, dispose() {}, transcribe: async () => ({ text: backend }) });
  const tries: string[] = [];
  const onGpu = new TranscribeCppEngine({ modelPath: 'x.gguf', language: 'ro', load: async (file, opts) => (tries.push(opts.backend), fakeModel('Metal', 'gpu')) });
  await onGpu.load();
  const failing: string[] = [];
  const onCpu = new TranscribeCppEngine({
    modelPath: 'x.gguf',
    language: 'ro',
    load: async (file, opts) => {
      failing.push(opts.backend);
      if (opts.backend !== 'cpu') throw new Error('stand-in: Metal could not allocate the model');
      return fakeModel('CPU', 'cpu');
    },
  });
  await onCpu.load();
  const text = (await onCpu.transcribe(new Float32Array(SR))).text;
  t.check('UNIT-GPU-02', 'transcribe.cpp: loaded on the GPU first; when the GPU load fails, loaded on the CPU and still transcribes, saying why',
    tries.join() === 'auto' && onGpu.device === 'GPU (Metal)' && !onGpu.fallback
      && failing.join() === 'auto,cpu' && onCpu.device === 'CPU' && /Metal could not allocate/.test(String(onCpu.fallback)) && text === 'CPU',
    `GPU: tried ${tries.join()} -> ${onGpu.device}; failing GPU: tried ${failing.join()} -> ${onCpu.device} (${onCpu.fallback})`);
  t.check('UNIT-GPU-03', 'transcribe.cpp device names: Metal/MTL0/CUDA0/Vulkan0 are the GPU, CPU and a CPU-accelerated backend are the CPU',
    [['Metal', 'gpu', 'GPU (Metal)'], ['MTL0', 'gpu', 'GPU (Metal)'], ['CUDA0', 'gpu', 'GPU (CUDA)'], ['Vulkan0', 'gpu', 'GPU (Vulkan)'], ['CPU', 'cpu', 'CPU'], ['cpu_accel', 'accel', 'CPU']]
      .every(([backend, type, want]) => describeDevice(fakeModel(backend, type)) === want));

  // A sidecar (whisper-server, the NeMo server) that dies on the GPU is started again on the CPU; a missing program is not.
  const script = path.join(dir, 'fake-sidecar.mjs');
  fs.writeFileSync(script, `import http from 'node:http';
const [port, mode] = process.argv.slice(2);
if (mode !== 'cpu') { console.error('stand-in: GPU init failed'); process.exit(3); }
http.createServer((req, res) => res.end(JSON.stringify({ status: 'ok' }))).listen(Number(port), '127.0.0.1');
`);
  class FakeSidecar extends SidecarEngine {
    cpuFallback = true;
    bin: string | undefined;
    commands: string[] = [];
    command(port, { cpu }) {
      this.commands.push(cpu ? 'cpu' : 'gpu');
      return { name: 'fake', bin: this.bin ?? process.execPath, args: [script, String(port), cpu ? 'cpu' : 'gpu'], missing: 'fake program missing' };
    }
  }
  const sidecar = new FakeSidecar();
  await sidecar.load();
  await sidecar.unload();
  const missing = new FakeSidecar();
  missing.bin = path.join(dir, 'no-such-program');
  const missingError = await missing.load().then(() => null, (err) => err.message);
  t.check('UNIT-GPU-04', 'a model process that fails to start on the GPU is started again on the CPU; a missing program is reported, not retried',
    sidecar.commands.join() === 'gpu,cpu' && sidecar.device === 'CPU' && /GPU init failed/.test(String(sidecar.fallback))
      && missingError === 'fake program missing' && missing.commands.join() === 'gpu',
    `started ${sidecar.commands.join(' then ')} -> ${sidecar.device}; missing program: ${missingError} after ${missing.commands.join()}`);

  // The real engines ask for the GPU first and the CPU on the retry.
  const whisper = new WhisperCppEngine({ bin: 'whisper-server', modelPath: 'm.bin', port: 1, language: 'ro', threads: 4 });
  const nemo = new PythonNemoEngine({ id: 'jackrabbit-110m-ro', modelDir: 'd', nemo: { model: 'a.nemo', decoder: 'ctc' }, threads: 4 });
  const nemoDevices = fs.readFileSync(path.join(ROOT, 'python', 'nemo_server.py'), 'utf8').match(/"--device", choices=\[([^\]]*)\]/)?.[1].match(/[\w-]+/g) ?? [] as string[];
  const arg = (cmd, flag) => cmd.args[cmd.args.indexOf(flag) + 1];
  const [wGpu, wCpu, nGpu, nCpu] = [whisper.command(1, { cpu: false }), whisper.command(1, { cpu: true }), nemo.command(1, { cpu: false }), nemo.command(1, { cpu: true })];
  t.check('UNIT-GPU-05', 'whisper-server gets --no-gpu only on the CPU retry; the NeMo server gets --device auto, then cpu (choices it accepts), with MPS fallback on',
    whisper.cpuFallback && nemo.cpuFallback && !wGpu.args.includes('--no-gpu') && wCpu.args.includes('--no-gpu')
      && arg(nGpu, '--device') === 'auto' && arg(nCpu, '--device') === 'cpu' && ['auto', 'cpu'].every((d) => nemoDevices.includes(d))
      && nGpu.env?.PYTORCH_ENABLE_MPS_FALLBACK === '1'
      && ([['whisper_backend_init_gpu: using MTL0 backend', 'GPU (Metal)'], ['whisper_backend_init_gpu: using Metal backend', 'GPU (Metal)'],
        ['whisper_backend_init_gpu: using CUDA0 backend', 'GPU (CUDA)'], ['whisper_backend_init_gpu: using Vulkan0 backend', 'GPU (Vulkan)'],
        ['whisper_backend_init_gpu: no GPU found', 'CPU'], ['whisper_backend_init_gpu: failed to initialize MTL0 backend', 'CPU'],
        ['whisper_backend_init: using BLAS backend', null], ['whisper_init_with_params_no_state: use gpu    = 1', null]] as [line: string, want: string | null][])
        .every(([line, want]) => (whisper.deviceFromLog(line) ?? null) === want),
    `whisper ${wCpu.args.slice(-1)}; nemo --device ${arg(nGpu, '--device')} / ${arg(nCpu, '--device')}; server accepts ${nemoDevices.join('/')}`);

  // transcribe.cpp mid-meeting: the GPU fails on a sentence. The CPU is tried on the same audio: if it works the GPU was
  // at fault and the model stays on the CPU; if it fails too, the audio was, and the model stays on the GPU.
  const midMeeting = async (cpuWorks) => {
    const disposed: string[] = [];
    const model = (backend, type, fails) => ({ ...fakeModel(backend, type), dispose: () => disposed.push(backend), transcribe: async () => { if (fails) throw new Error(`stand-in: ${backend} failed`); return { text: backend }; } });
    const engine = new TranscribeCppEngine({ modelPath: 'x.gguf', language: 'ro', load: async (file, opts) => (opts.backend === 'cpu' ? model('CPU', 'cpu', !cpuWorks) : model('Metal', 'gpu', true)) });
    await engine.load();
    const text = await engine.transcribe(new Float32Array(SR)).then((r) => r.text, (err) => `threw ${err.message}`);
    return { text, device: engine.device, fallback: engine.fallback, disposed: disposed.join() };
  };
  const moved = await midMeeting(true);
  const stayed = await midMeeting(false);
  t.check('UNIT-GPU-06', 'transcribe.cpp: the GPU fails on a sentence the CPU can do: the sentence is kept and the model stays on the CPU; when the CPU fails too, the error is the audio\'s and the model stays on the GPU',
    moved.text === 'CPU' && moved.device === 'CPU' && /Metal failed/.test(String(moved.fallback)) && moved.disposed === 'Metal'
      && stayed.text === 'threw stand-in: Metal failed' && stayed.device === 'GPU (Metal)' && !stayed.fallback && stayed.disposed === 'CPU',
    `CPU works: "${moved.text}" on ${moved.device}, disposed ${moved.disposed}; CPU fails too: ${stayed.text}, on ${stayed.device}, disposed ${stayed.disposed}`);

  // transcribe.cpp stops a decoding whose output began repeating, or that reached its limit, and throws with the text so
  // far (OutputRepetition, OutputTruncated). That is the model's answer for the audio, not a GPU fault: on 2026-11-09
  // one such sentence moved Canary to the CPU for the last 70 minutes of the soak (STRESS-SOAK-03/06/08).
  {
    const { OutputRepetition, OutputTruncated, BackendError } = await import('transcribe-cpp');
    const stopped = (Cls, text) => Object.assign(new Cls('stand-in stopped', 1), { partialResult: { text, rawText: text, aborted: false, truncated: true } });
    const run = async (thrown, device = 'gpu') => {
      const loads: string[] = [];
      const engine = new TranscribeCppEngine({ modelPath: 'x.gguf', language: 'ro', load: async (file, opts) => {
        loads.push(opts.backend);
        return { ...fakeModel(opts.backend === 'cpu' || device === 'cpu' ? 'CPU' : 'Metal', opts.backend === 'cpu' || device === 'cpu' ? 'cpu' : 'gpu'), transcribe: async () => { throw thrown; } };
      } });
      await engine.load();
      const text = await engine.transcribe(new Float32Array(SR)).then((r) => r.text, (err) => `threw ${err.name}`);
      return { text, device: engine.device, fallback: engine.fallback, loads: loads.join() };
    };
    const rep = await run(stopped(OutputRepetition, ' contractul de mentenanță expiră '));
    const cut = await run(stopped(OutputTruncated, 'prima parte'));
    const onCpu = await run(stopped(OutputRepetition, 'pe procesor'), 'cpu');
    const fault = await run(Object.assign(new BackendError('stand-in: Metal failed', 1), { partialResult: { text: 'not this' } }));
    t.check('UNIT-GPU-08', 'transcribe.cpp: a sentence whose output began repeating, or reached the limit, keeps its text so far and the model stays on the GPU (no CPU load); on the CPU too; any other GPU error still tries the CPU',
      rep.text === 'contractul de mentenanță expiră' && rep.device === 'GPU (Metal)' && !rep.fallback && rep.loads === 'auto'
        && cut.text === 'prima parte' && cut.device === 'GPU (Metal)' && cut.loads === 'auto'
        && onCpu.text === 'pe procesor' && onCpu.device === 'CPU'
        && fault.text === 'threw BackendError' && fault.loads === 'auto,cpu' && fault.device === 'GPU (Metal)',
      `repeating: "${rep.text}" on ${rep.device}, loads ${rep.loads}; truncated: "${cut.text}" on ${cut.device}; on the CPU: "${onCpu.text}"; other error: ${fault.text}, loads ${fault.loads}, on ${fault.device}`);
  }

  // sherpa-onnx (#60, Parakeet Redux): the engine the transcriber builds for it, with a stand-in recognizer.
  {
    const redux = findModel('parakeet-redux') as Model;
    // The transcriber runs it in a process of its own (#102), on the engine it would have built in this one.
    const child = new Transcriber(config).createEngine(redux, () => {}) as ChildEngine;
    const built = new SherpaOnnxEngine(child.spec.options as ConstructorParameters<typeof SherpaOnnxEngine>[0]);
    const configs: any[] = [];
    const heard: { samples: number; sampleRate: number }[] = [];
    const engine = new SherpaOnnxEngine({
      modelDir: '/m/parakeet-redux', sherpa: redux.sherpa as NonNullable<Model['sherpa']>, threads: 4,
      create: async (c) => (configs.push(c), {
        createStream: () => ({ acceptWaveform: (w) => heard.push({ samples: w.samples.length, sampleRate: w.sampleRate }) }),
        decodeAsync: async () => ({ text: ' Bună ziua. ' }),
      }),
    });
    await engine.load();
    const result = await engine.transcribe(new Float32Array(SR * 2));
    const mc = configs[0]?.modelConfig ?? {};
    const killed = new SherpaOnnxEngine({ modelDir: 'd', sherpa: redux.sherpa as NonNullable<Model['sherpa']>, threads: 4, create: async () => { configs.push('never'); return null as any; } });
    killed.kill();
    const refused = await killed.load().then(() => 'loaded', (err) => err.message);
    t.check('UNIT-SHERPA-01', 'sherpa-onnx (Parakeet Redux): the transcriber builds its engine from the model folder, in a process of its own (#102); the recognizer gets the encoder, decoder, joiner and tokens from that folder as a NeMo transducer on the CPU with THREADS threads; a sentence goes in whole at 16 kHz and its text comes back trimmed; it runs on the CPU and takes no prompt; killed before it loads, it never loads',
      child instanceof ChildEngine && child.spec.module === './sherpa-onnx.ts' && child.spec.exported === 'SherpaOnnxEngine' && child.name === redux.label
        && built.config.modelConfig.transducer.encoder === path.join(modelPath(redux), 'encoder.onnx') && built.config.modelConfig.numThreads === config.threads
        && mc.transducer?.encoder === '/m/parakeet-redux/encoder.onnx' && mc.transducer?.decoder === '/m/parakeet-redux/decoder.onnx' && mc.transducer?.joiner === '/m/parakeet-redux/joiner.onnx'
        && mc.tokens === '/m/parakeet-redux/tokens.txt' && mc.modelType === 'nemo_transducer' && mc.provider === 'cpu' && mc.numThreads === 4
        && configs[0]?.featConfig?.sampleRate === SR && heard.length === 1 && heard[0].samples === SR * 2 && heard[0].sampleRate === SR
        && result.text === 'Bună ziua.' && engine.device === 'CPU' && !engine.supportsPrompt && /not loaded: the server is stopping/.test(refused) && configs.length === 1,
      `built ${child.constructor.name} running ${child.spec.exported} from ${path.relative(ROOT, built.config.modelConfig.transducer.encoder)}; ${mc.modelType} on ${mc.provider}, ${mc.numThreads} threads; heard ${heard.map((h) => `${h.samples} samples at ${h.sampleRate} Hz`).join()}; "${result.text}" on ${engine.device}; killed: ${refused}`);

    // The real sherpa-onnx with the model's files missing (a download cut short, a folder emptied by hand): the load
    // fails with an error the page can show, and the server, which runs the recognizer in its own process, goes on.
    const empty = scratch('sherpa-missing');
    const missing = new SherpaOnnxEngine({ modelDir: empty, sherpa: redux.sherpa as NonNullable<Model['sherpa']>, threads: 1 });
    const failed = await missing.load().then(() => 'loaded', (err) => err.message);
    // The same in its own process, as the transcriber runs it: the error comes back from there, and the process ends.
    const away = new ChildEngine({ name: redux.label, spec: { module: './sherpa-onnx.ts', exported: 'SherpaOnnxEngine', options: { modelDir: empty, sherpa: redux.sherpa, threads: 1 } } });
    const failedAway = await away.load().then(() => 'loaded', (err) => err.message);
    t.check('UNIT-SHERPA-02', 'the real sherpa-onnx with Parakeet Redux\'s files missing: the load fails with an error, this process goes on, nothing is loaded; in its own process the same error comes back and no process is left',
      failed !== 'loaded' && missing.recognizer === null && missing.device === null && failedAway === failed && away.child === null && away.device === null,
      `load: ${failed}; in its own process: ${failedAway}, process ${away.child ? 'left running' : 'gone'}`);
  }

  // An in-process engine in a process of its own (#102): ChildEngine with a stand-in engine module (`spec.module` may be
  // absolute), 120 ms a sentence. It says where the model runs and whether it takes a prompt, a sentence's samples and
  // prompt reach it, an error the engine throws comes back with its name, a move to the CPU is seen after the sentence
  // it happened on; unload() ends the process; a failed load leaves none; kill() during a load ends it at once (#62); a
  // crash mid-sentence is reported (onCrash) before the sentence fails (#45); the server dying takes the process along.
  {
    const standIn = path.join(dir, 'stand-in-engine.mjs');
    fs.writeFileSync(standIn, `export class StandIn {
  constructor(o) { this.o = o; this.device = null; this.fallback = null; this.supportsPrompt = false; }
  async load() {
    await new Promise((r) => setTimeout(r, this.o.loadMs ?? 0));
    if (this.o.fail) throw new Error('no such model file');
    this.device = 'GPU (stand-in)';
    this.supportsPrompt = true;
  }
  async transcribe(samples, opts = {}) {
    if (samples.length === 7) throw Object.assign(new Error('bad audio'), { name: 'BadAudio' });
    if (samples.length === 5) Object.assign(this, { device: 'CPU', fallback: 'GPU lost' });
    await new Promise((r) => setTimeout(r, this.o.ms ?? 0));
    return { text: process.pid + ' ' + (samples instanceof Float32Array ? samples.length : 'not samples') + (opts.prompt ? ' ' + opts.prompt : '') };
  }
  async unload() {}
  kill() {}
}
`);
    const alive = (pid: number | undefined) => {
      try {
        return Boolean(pid) && process.kill(pid as number, 0);
      } catch {
        return false;
      }
    };
    const gone = async (pid: number | undefined, ms = 3000) => {
      for (const t0 = Date.now(); alive(pid) && Date.now() - t0 < ms; ) await sleep(20);
      return !alive(pid);
    };
    const spec = (options: Record<string, unknown> = {}) => ({ module: standIn, exported: 'StandIn', options: { ms: 120, ...options } });
    const crashes: string[] = [];
    const engine = new ChildEngine({ name: 'Stand-in', spec: spec(), onCrash: (m) => crashes.push(m) });
    await engine.load();
    const pid = engine.child?.pid;
    const loaded = `${engine.device}, prompt ${engine.supportsPrompt}`;
    const said = (await engine.transcribe(new Float32Array(SR), { prompt: 'textul de dinainte' })).text;
    const threw = await engine.transcribe(new Float32Array(7)).then(() => 'no error', (err) => `${err.name}: ${err.message}`);
    await engine.transcribe(new Float32Array(5));
    const moved = `${engine.device}, ${engine.fallback}`;
    await engine.unload();
    const unloaded = await gone(pid);
    t.check('UNIT-ENG-07', 'an engine in a process of its own (#102): its device and prompt support come from there, a sentence and its prompt reach it and its text comes back, an engine error keeps its name, a move to the CPU is seen; unload() ends the process',
      loaded === 'GPU (stand-in), prompt true' && pid !== process.pid && said === `${pid} ${SR} textul de dinainte` && threw === 'BadAudio: bad audio'
        && moved === 'CPU, GPU lost' && unloaded && engine.child === null && crashes.length === 0,
      `loaded on ${loaded} in process ${pid}; "${said}"; ${threw}; then ${moved}; after unload the process is ${unloaded ? 'gone' : 'still running'}; ${crashes.length} crashes reported`);

    const failing = new ChildEngine({ name: 'Stand-in', spec: spec({ fail: true }) });
    const failedLoad = await failing.load().then(() => 'loaded', (err) => err.message);
    const slow = new ChildEngine({ name: 'Stand-in', spec: spec({ loadMs: 5000 }) });
    const t0 = Date.now();
    const slowLoad = slow.load().then(() => 'loaded', (err) => err.message);
    await sleep(300);
    const slowPid = slow.child?.pid;
    slow.kill();
    const killedLoad = await slowLoad;
    const killedMs = Date.now() - t0;
    const refused = await slow.load().then(() => 'loaded', (err) => err.message);
    t.check('UNIT-ENG-07', 'a load that fails there comes back with its error and leaves no process; kill() during a load ends the process and the load at once, and nothing is started after it',
      failedLoad === 'no such model file' && failing.child === null && /stopped \(SIGKILL\)/.test(killedLoad) && killedMs < 1500 && await gone(slowPid) && /not loaded: the server is stopping/.test(refused),
      `failed load: ${failedLoad}, process ${failing.child ? 'left' : 'gone'}; killed 300 ms into a 5 s load: "${killedLoad}" after ${killedMs} ms; then: ${refused}`);

    const crashing = new ChildEngine({ name: 'Stand-in', spec: spec(), onCrash: (m) => crashes.push(`${m} (${order.length} answers before)`) });
    const order: string[] = [];
    await crashing.load();
    const sentence = crashing.transcribe(new Float32Array(SR)).then(() => order.push('answered'), (err) => order.push(`failed: ${err.message}`));
    await sleep(40);
    process.kill(crashing.child?.pid as number, 'SIGKILL');
    await sentence;
    t.check('UNIT-ENG-07', 'its process killed mid-sentence: the crash is reported once, before the sentence fails, as a model process\'s is (#45)',
      crashes.length === 1 && /stopped \(SIGKILL\)\. \(0 answers before\)/.test(crashes[0] as string) && order.length === 1 && /^failed: Stand-in stopped/.test(order[0] as string) && crashing.child === null,
      `reported: ${crashes.join(' | ')}; the sentence: ${order.join()}`);

    // A server that dies without unloading (killed): its model's process ends with it, as the channel to it closes.
    const server = path.join(dir, 'dying-server.ts');
    fs.writeFileSync(server, `import { ChildEngine } from ${JSON.stringify(path.join(ROOT, 'lib', 'engines', 'child.ts'))};
const engine = new ChildEngine({ name: 'Stand-in', spec: ${JSON.stringify(spec())} });
await engine.load();
console.log('model process', engine.child.pid);
setInterval(() => {}, 1000);
`);
    const dying = (await import('node:child_process')).spawn(process.execPath, [server], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    dying.stdout.on('data', (d) => (out += d));
    for (const t1 = Date.now(); !/model process \d+/.test(out) && Date.now() - t1 < 10000; ) await sleep(20);
    const orphan = Number(out.match(/model process (\d+)/)?.[1]);
    dying.kill('SIGKILL');
    const orphanGone = await gone(orphan);
    if (!orphanGone && orphan) process.kill(orphan, 'SIGKILL');
    t.check('UNIT-ENG-07', 'a server killed with its model loaded: the model\'s process ends too, within 3 s',
      orphan > 0 && orphanGone, `model process ${orphan || 'never started'} ${orphanGone ? 'ended with the server' : 'still running 3 s after the server died'}`);

    // The real transcriber on it: the process killed mid-sentence, two sentences waiting (UNIT-ENG-02's case, #45).
    const keepKey = config.elevenlabs.apiKey;
    config.elevenlabs.apiKey = 'stand-in'; // makes the cloud model count as installed; the engine is the stand-in
    const engines: ChildEngine[] = [];
    class InItsOwnProcess extends Transcriber {
      createEngine(model: Model, onCrash: OnCrash) {
        const e = new ChildEngine({ name: model.label, spec: spec({ ms: 200 }), onCrash });
        engines.push(e);
        return e;
      }
    }
    const tr = new InItsOwnProcess(structuredClone(config));
    const logError = console.error;
    console.error = () => {};
    try {
      await tr.select('elevenlabs-scribe-v2');
      const first = engines[0]?.child?.pid;
      const sentences = [1, 2, 3].map((k) => tr.transcribe(new Float32Array(k * 1000)));
      await sleep(80);
      process.kill(first as number, 'SIGKILL');
      const results = await Promise.allSettled(sentences);
      const texts = results.map((x) => (x.status === 'fulfilled' ? x.value.text : `failed: ${x.reason.message}`));
      const second = engines[1]?.child?.pid;
      await tr.shutdown();
      const left = await gone(second);
      t.check('UNIT-ENG-08', 'the transcriber on an engine in its own process, killed mid-sentence with two sentences waiting: it is started again, all three are transcribed by the new process, none fails; after shutdown() no process is left',
        engines.length === 2 && second !== undefined && second !== first && texts.join() === [1000, 2000, 3000].map((n) => `${second} ${n}`).join() && tr.pending === 0 && left,
        `${engines.length} processes (killed ${first}, then ${second}); ${texts.join(' | ')}; after shutdown ${left ? 'none left' : `${second} still running`}`);
    } finally {
      console.error = logError;
      await tr.shutdown();
      config.elevenlabs.apiKey = keepKey;
    }
  }

  // The page is told where the model runs, and when it moves to the CPU mid-meeting (a stand-in engine).
  const keepKey = config.elevenlabs.apiKey;
  config.elevenlabs.apiKey = 'stand-in'; // makes the cloud model count as installed; the engine is the stand-in below
  const engine = { device: 'GPU (Metal)', fallback: null, load: async () => {}, unload: async () => {}, kill: () => {}, transcribe: async () => ({ text: 'merge' }) };
  class OnGpu extends Transcriber {
    createEngine() {
      return engine;
    }
  }
  const tr = new OnGpu(structuredClone(config));
  const told: any[] = []; // the status messages
  tr.on('state', (s) => told.push(s));
  const logError = console.error;
  const logged: string[] = [];
  console.error = (...a) => logged.push(a.join(' '));
  try {
    await tr.select('elevenlabs-scribe-v2');
    const ready = tr.status();
    await tr.transcribe(new Float32Array(SR));
    const quiet = told.length;
    Object.assign(engine, { device: 'CPU', fallback: 'stand-in: out of video memory' });
    await tr.transcribe(new Float32Array(SR));
    const moved = told.at(-1);
    t.check('UNIT-GPU-07', 'the status names the device; a model that moves to the CPU mid-meeting tells the page (device, reason) and the terminal, once',
      ready.state === 'ready' && ready.device === 'GPU (Metal)' && !ready.fallback && / on GPU \(Metal\)/.test(ready.message)
        && told.length === quiet + 1 && moved.state === 'ready' && moved.device === 'CPU' && moved.fallback === 'stand-in: out of video memory'
        && logged.some((l) => /moved to the CPU, the GPU failed: stand-in: out of video memory/.test(l)),
      `ready: ${ready.message} (${ready.device}); after the move: ${moved.device}, ${moved.fallback}; ${told.length - quiet} status message(s) for the move`);
  } finally {
    console.error = logError;
    tr.kill();
    config.elevenlabs.apiKey = keepKey;
  }
}

// Speech at 1–3.5 s and 5–7 s: each connection gets its lead-in, the speech and ≤ 0.2 s after it, not the pause.
const sentence = (p, from, to) => p && p[0] <= from * SR && p[1] >= to * SR && p[1] <= (to + 0.25) * SR;
t.check('UNIT-CLOUD-02', 'two sentences: one connection each, committed once, each sent its own audio only (not the pause after it), no frame twice',
  c.sentences.length === 2 && c.sentences.every((x) => x.commits === 1) && apart(c.pieces) && sentence(c.pieces[0], 1, 3.5) && sentence(c.pieces[1], 5, 7),
  `${c.fake.connections.length} connections; sent ${c.pieces.map(span).join(', ')} of ${secs(8.5 * SR)}`);
t.check('UNIT-CLOUD-02', 'the finals are ElevenLabs\' committed texts, the live text its partial texts, and the second sentence gets the first as context',
  c.finals.map((f) => f.text).join(' | ') === 'propoziția 1 | propoziția 2' && c.finals.every((f) => f.model === 'elevenlabs-scribe-v2')
    && c.partials.length > 0 && c.partials.every((p) => p.text === `ascult ${c.finals.findIndex((f) => f.id === p.id) + 1}`)
    && c.sentences[0].previousText.every((x) => x === null) && c.sentences[1].previousText[0] === 'propoziția 1' && c.sentences[1].previousText.slice(1).every((x) => x === null),
  `finals ${c.finals.map((f) => f.text).join(' | ')}; ${c.partials.length} live texts (${[...new Set(c.partials.map((p) => p.text))].join(', ')}); context ${JSON.stringify(c.sentences.map((x) => x.previousText[0]))}`);

c = await cloud(noisy(concat(quiet(1), loud(25), quiet(1.5), loud(0.1), quiet(1.5))));
const click = c.sentences.filter((x) => !x.commits);
t.check('UNIT-CLOUD-03', 'speech split at the longest sentence: two connections whose audio meets exactly, nothing sent twice or left out',
  c.sentences.filter((x) => x.commits).length === 2 && apart(c.pieces.slice(0, 2)) && c.pieces[0]?.[1] === c.pieces[1]?.[0] && c.finals.length === 2,
  `sent ${c.pieces.slice(0, 2).map(span).join(', ')}; ${c.finals.length} finals`);
t.check('UNIT-CLOUD-03', 'a click: its connection is closed without a commit, and it gives no line',
  click.length <= 1 && click.every((x) => x.closed) && c.fake.connections.every((x) => x.closed) && c.finals.length === 2,
  `${click.length} uncommitted connection(s), ${click.map((x) => secs(x.audio.length)).join(', ')} sent`);

c = await cloud(noisy(concat(quiet(1), loud(2), quiet(1.5))), { fail: (x) => (x.index === 1 ? 'transcriber_error' : null) });
t.check('UNIT-CLOUD-04', 'the commit fails once: the sentence is sent again, whole, on a new connection, and still transcribed, with no error shown',
  c.sentences.length === 2 && c.sentences[0].commits === 1 && !c.sentences[0].committed && c.sentences[1].committed && c.pieces[1]?.[0] <= c.pieces[0]?.[0]
    && c.finals.map((f) => f.text).join() === 'propoziția 2' && !c.errors.length,
  `sent ${c.pieces.map(span).join(', then ')}; finals ${c.finals.map((f) => f.text).join(' | ')}; errors ${c.errors.join(' | ') || 'none'}`);

c = await cloud(noisy(concat(quiet(1), loud(2), quiet(1.5), loud(2), quiet(1.5))), { fail: (x) => (x.index === 1 || x.index === 2 ? 'quota_exceeded' : null) });
t.check('UNIT-CLOUD-05', 'the commit and its retry fail: one error with ElevenLabs\' reason, and the next sentence is transcribed',
  c.errors.length === 1 && /stand-in quota_exceeded\. The ElevenLabs account has no credits left/.test(c.errors[0]) && c.finals.map((f) => f.text).join() === 'propoziția 3',
  `errors ${c.errors.join(' | ')}; finals ${c.finals.map((f) => f.text).join(' | ')}`);

c = await cloud(noisy(concat(quiet(1), loud(2), quiet(1.5), loud(1.5))), {}, { close: true });
t.check('UNIT-CLOUD-06', 'closed mid-sentence (Ctrl+C, the window closed): the sentence is committed and saved before drain() returns',
  c.sentences.length === 2 && c.sentences.every((x) => x.committed) && c.text.split('\n').filter(Boolean).length === 2 && /propoziția 2/.test(c.text),
  JSON.stringify(c.text));

// ---------- whose voice it is (lib/voices.ts) ----------
{
  const tone = (hz: number) => bandPowers(Float32Array.from({ length: 512 }, (_, i) => 0.1 * Math.sin((2 * Math.PI * hz * i) / SR)));
  const powers = [400, 1000, 3000].map(tone);
  const inBand = powers.map((p, band) => 10 * Math.log10(p[band] / 0.005)); // a sine of amplitude 0.1: 0.005
  const beside = powers.map((p, band) => 10 * Math.log10(Math.max(...p.filter((_, other) => other !== band)) / 0.005));
  t.check('UNIT-VOICE-01', 'the power of a frame by band: a tone at 400, 1000 and 3000 Hz counts whole in the low, middle and high band and nowhere else; hum (50 Hz) hardly counts, and neither does part of a frame',
    inBand.every((x) => Math.abs(x) < 0.1) && beside.every((x) => x < -50) && tone(50).every((p) => p < 0.005 / 20) && bandPowers(new Float32Array(100)).join() === '0,0,0',
    `in its band ${inBand.map((x) => x.toFixed(2)).join(', ')} dB, beside it at most ${Math.max(...beside).toFixed(0)} dB; 50 Hz ${(10 * Math.log10(Math.max(...tone(50)) / 0.005)).toFixed(0)} dB`);
  // Made by hand: two people's syllables, 0.1 s to 0.4 s long at random, each on one mic and 10 dB down and 5 frames
  // later on the other two mics, over steady noise.
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const frames = 200 + 2 * REACH;
  const syllables = () => {
    const out = new Float64Array(frames);
    for (let i = 0; i < frames;) {
      const p = 10 ** (-(20 + 15 * random()) / 10);
      for (const to = i + 3 + Math.floor(9 * random()); i < to && i < frames; i++) out[i] = p;
    }
    return out;
  };
  const draws = Array.from({ length: 10 }, () => [syllables(), syllables()]); // in one of ten, two people happen to have much the same rhythm
  const [first, second] = draws[0];
  const late = (x: Float64Array, by = 5) => x.map((_, i) => 0.1 * (x[i - by] ?? 0));
  const sum = (...xs: Float64Array[]) => Float64Array.from({ length: frames }, (_, i) => xs.reduce((s, x) => s + x[i], 1e-6));
  const at = Array.from({ length: 200 }, (_, i) => i + REACH);
  const most = (mics: Float64Array[], mic: number) => { // the frame 90 % are below, as CrosstalkGate.ownVoice() has it
    const over = standsOut([mics], mic, at).over.map(([x]) => x).sort((a, b) => a - b);
    return over[Math.floor(0.9 * (over.length - 1))];
  };
  const got = { one: 0, people: [] as number[], between: 0 }; // the most any of the draws gives, but for the people: each
  for (const [a, b] of draws) {
    const both = [sum(a, late(b)), sum(b, late(a)), sum(late(a), late(b))];
    got.one = Math.max(got.one, most([sum(a), sum(late(a)), sum(late(a))], 1));
    got.people.push(most(both, 0), most(both, 1));
    got.between = Math.max(got.between, most(both, 2));
  }
  got.people.sort((a, b) => a - b);
  const typical = got.people[got.people.length / 2 - 1];
  t.check('UNIT-VOICE-02', 'how far a mic stands out from the others: a mic that hears another\'s person, quieter and later, or two others\' people at once, by hardly anything; each of two people talking at once, on their own mic, by far more',
    got.one < 1 && got.between < 2 && got.people[0] > 2 && typical > 4,
    `ten times: overhears one person at most ${got.one.toFixed(1)} dB, two at most ${got.between.toFixed(1)} dB; the two people on their own mics ${got.people[0].toFixed(1)} dB at least, half of them over ${typical.toFixed(1)} dB`);
  // An overhearing mic whose noise filter cuts it off for 0.1 s now and then, and a mic without signal beside it.
  const silent = new Float64Array(frames);
  const cut = sum(late(first)).map((p, i) => (i % 25 < 3 ? 1e-9 : p));
  const withSilent = [[], [silent], [silent, silent]].map((none) => most([sum(first), cut, ...none], 1));
  const alone = most([sum(first), silent], 0);
  t.check('UNIT-VOICE-03', 'a silent mic (muted, or not connected) changes nothing in how far another stands out; with no other mic to be heard, a person\'s own does',
    withSilent.every((x) => x < 2 && x === withSilent[0]) && alone > 4, `${withSilent.map((x) => `${x.toFixed(1)} dB`).join(', ')} beside none, one and two silent mics; alone ${alone.toFixed(1)} dB`);
  // The first mic's sound lost for 0.3 s and 0.6 s (digital silence): what the second overhears there stands out from
  // nothing, so those frames are not judged; two people at once are still told apart by the others.
  const holes = [10, 20].map((length) => {
    const lose = (x: Float64Array) => x.map((p, i) => (i >= 80 && i < 80 + length ? 0 : p));
    return { judged: standsOut([[lose(sum(first)), sum(late(first))]], 1, at).at.length, overhears: most([lose(sum(first)), sum(late(first))], 1),
      people: [0, 1].map((mic) => most([lose(sum(first, late(second))), sum(second, late(first))], mic)) };
  });
  t.check('UNIT-VOICE-06', 'one mic\'s sound lost for 0.3 s and 0.6 s while the other goes on: those moments are left out, what a mic only overhears still stands out by hardly anything, and each of two people talking at once by far more',
    holes.every(({ judged, overhears, people }, k) => judged < 200 - 10 * (k + 1) && judged > 180 - 10 * (k + 1) && overhears < 1 && people.every((x) => x > 4)),
    holes.map(({ judged, overhears, people }) => `${judged} of 200 frames judged, overhears ${overhears.toFixed(1)} dB, own ${people.map((x) => x.toFixed(1)).join(', ')} dB`).join('; '));
  // How much later the second mic delivers what it hears: 0.26 s to 0.35 s, and the same for the first mic.
  const lags = [8, 9, 11].map((by) => ({
    ms: by * 32,
    overhears: [most([sum(first), sum(late(first, by))], 1), most([sum(late(first, by)), sum(first)], 0)],
    people: [most([sum(first, late(second, by)), sum(second, late(first, by))], 0), most([sum(first, late(second, by)), sum(second, late(first, by))], 1)],
  }));
  t.check('UNIT-VOICE-04', 'a mic that delivers its audio 0.26 to 0.35 s after another, or before it: what it only overhears still stands out by hardly anything, and its own person by far more',
    lags.every(({ overhears, people }) => overhears.every((x) => x < 1) && people.every((x) => x > 4)),
    lags.map(({ ms, overhears, people }) => `${ms} ms: overhears ${overhears.map((x) => x.toFixed(1)).join(', ')} dB, own ${people.map((x) => x.toFixed(1)).join(', ')} dB`).join('; '));
  // 0.6 s of speech in a noisy room (-45 dBFS), which mic 2 hears 7 dB quieter than mic 1; in one of its frames there is
  // a click, all of it over 2 kHz. Ten draws of the noise and of what is said.
  const scores = (click: boolean) => Array.from({ length: 10 }, () => {
    const g = new CrosstalkGate(2, config.crosstalkDb);
    const said = syllables();
    const [from, to] = [60, 78]; // frames
    const samples = (heard: (i: number) => number, i: number, clicks: boolean) => Float32Array.from({ length: 512 }, (_, k) => {
      const at = (hz: number) => Math.sin((2 * Math.PI * hz * (i * 512 + k)) / SR);
      return (i >= from && i < to ? 1.2 * Math.sqrt(heard(i)) * (at(400) + 0.4 * at(1100)) : 0) + 0.0195 * (random() - 0.5) + (clicks ? 0.03 * at(3000) : 0);
    });
    for (let i = 0; i < to + 30; i++) {
      const mics = [samples((n) => said[n], i, false), samples((n) => 0.2 * said[n], i, click && i === from + 8)];
      g.push(mics.map((x) => ({ samples: x, level: rms(x), loud: i >= from && i < to, index: i })));
    }
    return g.ownVoice(1, (from * 512) / SR, (to * 512) / SR);
  });
  const [without, clicked] = [scores(false), scores(true)].map((xs) => Math.max(...xs));
  t.check('UNIT-VOICE-05', 'a click of one frame in 0.6 s that a mic only overhears, in a noisy room: still nobody\'s own voice (under 1)',
    without < 1 && clicked < 1, `ten times: at most ${without.toFixed(2)}, with a click ${clicked.toFixed(2)}`);
}

// ---------- crosstalk gate and two-mic session (need Silero) ----------
const silero = fs.existsSync(config.vad.sileroModel);
const { A, B } = speakers();
const lead = (x) => concat(silence(1.5), x); // people start talking a moment after Start; the gate learns the noise then
// A mic needs this many speech frames to make a sentence; fewer stray frames (a word's echo dying away) are harmless.
const SENTENCE_FRAMES = Math.round(config.vad.minSpeechMs / 32);

/**
 * Run two mic signals through per-mic analysis + the gate; count speech frames kept per mic. With `late`, the detector
 * notices speech that starts after a pause (0.5 s or more) that many frames late, as Silero does when someone starts
 * softly ("Era…"): on the FLEURS Romanian recordings up to 24 frames (0.8 s).
 */
function gate(m1, m2, marginDb = config.crosstalkDb, late = 0) {
  const segs = [0, 1].map(() => new Segmenter({ ...config.vad, detector: createDetector(config.vad) }));
  const g = new CrosstalkGate(2, marginDb);
  const kept = [0, 0];
  const speech = [0, 0];
  const pause = [Infinity, Infinity]; // per mic: frames since the detector last heard speech
  const unnoticed = [0, 0]; // frames of speech the detector has yet to notice
  const n = Math.min(m1.length, m2.length);
  for (let i = 0; i + 1600 <= n; i += 1600) {
    const f = [segs[0].analyze(m1.subarray(i, i + 1600)), segs[1].analyze(m2.subarray(i, i + 1600))];
    for (let k = 0; k < f[0].length; k++) {
      f.forEach((frames, mic) => {
        const frame = frames[k];
        if (frame.loud && pause[mic] >= 16) unnoticed[mic] = late;
        pause[mic] = frame.loud ? 0 : pause[mic] + 1;
        if (frame.loud && unnoticed[mic] > 0) {
          unnoticed[mic]--;
          frame.loud = false;
        }
        speech[mic] += Number(frame.loud);
      });
      g.push([f[0][k], f[1][k]])?.forEach((frame, mic) => (kept[mic] += Number(frame.loud)));
    }
  }
  return { kept, speech, g };
}

/** Part of a signal (seconds) made gainDb louder, as a far mic hears some sounds more than others. */
function louder(x, from, to, gainDb) {
  const out = Float32Array.from(x);
  const ramp = Math.round(0.02 * SR);
  const [a, b] = [from, to].map((sec) => Math.round(sec * SR));
  const k = 10 ** (gainDb / 20);
  for (let i = Math.max(0, a - ramp); i < Math.min(out.length, b + ramp); i++) {
    const w = i < a ? (i - (a - ramp)) / ramp : i >= b ? 1 - (i - b) / ramp : 1;
    out[i] *= 1 + (k - 1) * w;
  }
  return out;
}

if (!silero) {
  for (const id of ['UNIT-GATE-01', 'UNIT-GATE-02', 'UNIT-GATE-03', 'UNIT-GATE-04', 'UNIT-GATE-05', 'UNIT-GATE-06', 'UNIT-GATE-07',
    'UNIT-GATE-12', 'UNIT-GATE-13', 'UNIT-SESS-36', 'UNIT-SESS-37', 'UNIT-SESS-38', 'UNIT-SESS-39', 'UNIT-SESS-01', 'UNIT-SESS-02', 'UNIT-SESS-03', 'UNIT-SESS-04', 'UNIT-SESS-05', 'UNIT-SESS-16', 'UNIT-SESS-17', 'UNIT-SESS-18',
    'UNIT-SESS-24', 'UNIT-WAIT-01', 'UNIT-WAIT-02', 'UNIT-WAIT-03', 'UNIT-TAIL-01', 'UNIT-TAIL-02', 'UNIT-TAIL-03', 'UNIT-TAIL-04', 'UNIT-TAIL-05', 'UNIT-TAIL-06',
    'UNIT-WAIT-04', 'UNIT-WAIT-05', 'UNIT-WAIT-06']) {
    t.skip(id, 'crosstalk / two-mic session', `no ${config.vad.sileroModel} (npm run setup)`);
  }
} else {
  const quietMic = silence(1.5 + A.length / SR);
  let g = gate(...twoMics(lead(A), quietMic, { bleedDb: 12, lagMs: 150 }));
  t.check('UNIT-GATE-01', 'only A talks: mic 2 (bleed, Bluetooth lag) keeps too little to make a sentence', g.kept[1] < SENTENCE_FRAMES && g.kept[0] > 0.5 * g.speech[0], `kept ${g.kept} of ${g.speech}`);
  g = gate(...twoMics(lead(A), quietMic, { bleedDb: 6, lagMs: 150, gain2Db: 12, noise2: -50 }));
  t.check('UNIT-GATE-02', 'only A talks: a louder, noisier mic 2 keeps too little to make a sentence', g.kept[1] < SENTENCE_FRAMES, `kept ${g.kept} of ${g.speech}`);
  // Known limit: before the first moment of silence the gate can only compare raw volume, so a louder mic wins.
  g = gate(...twoMics(A, silence(A.length / SR), { bleedDb: 6, lagMs: 150, gain2Db: 12, noise2: -50 }));
  t.check('UNIT-GATE-05', 'speech from the very first moment, louder mic 2: mic 2 keeps too little to make a sentence', g.kept[1] < SENTENCE_FRAMES, `kept ${g.kept} of ${g.speech}`, { known: true });
  g = gate(...twoMics(lead(A), lead(B), { bleedDb: 12, lagMs: 150 }));
  t.check('UNIT-GATE-03', 'both talk at once: both mics keep their own speech', g.kept.every((k, mic) => k > 0.3 * g.speech[mic]), `kept ${g.kept} of ${g.speech}`);
  // A mic that sends digital silence (not connected) must not teach the gate a fake noise level.
  const [m1] = twoMics(concat(silence(2), A), silence(2 + A.length / SR));
  g = gate(m1, new Float32Array(m1.length));
  t.check('UNIT-GATE-04', 'a silent (unconnected) mic does not get a noise level', !g.g.floors[1].learned && g.g.floors[0].learned, g.g.report());
  // Issue #3: frames of a soft start the detector had not noticed yet were learned as background noise; the mic then
  // looked 10–20 dB noisier until the next long pause, and the other mic's bleed won.
  g = gate(...twoMics(lead(A), quietMic, { bleedDb: 12, lagMs: 150 }), config.crosstalkDb, 16);
  t.check('UNIT-GATE-06', 'only A talks, the detector notices A 0.5 s late: mic 2 keeps too little to make a sentence, mic 1 its speech',
    g.kept[1] < SENTENCE_FRAMES && g.kept[0] > 0.5 * g.speech[0], `kept ${g.kept} of ${g.speech} · ${g.g.report()}`);
  // Someone talks soon after Start: the few quiet frames before it must be enough for each mic's noise level, or the
  // louder mic wins.
  g = gate(...twoMics(concat(silence(0.5), A), silence(0.5 + A.length / SR), { bleedDb: 6, lagMs: 150, gain2Db: 12, noise2: -50 }));
  t.check('UNIT-GATE-07', 'A starts 0.5 s after Start, louder and noisier mic 2: mic 2 keeps too little to make a sentence',
    g.kept[1] < SENTENCE_FRAMES && g.kept[0] > 0.5 * g.speech[0], `kept ${g.kept} of ${g.speech} · ${g.g.report()}`);
  // Whose voice it is (ROOM-22). B talks 6 dB louder than A at the same time: over the whole sentence mic 1 is behind
  // mic 2, as it is when it only overhears B. How far its speech stands out from mic 2's tells the two apart.
  {
    const filtered = (x: Float32Array) => { // what a noise filter does to speech it takes for noise: 0 to 15 dB less of it, anew every 0.1 s
      let seed = 5;
      const gains = Array.from({ length: Math.ceil(x.length / 1600) + 1 }, () => 10 ** ((-15 * ((seed = (seed * 16807) % 2147483647) / 2147483647)) / 20));
      return x.map((v, i) => v * (gains[Math.floor(i / 1600)] + ((i % 1600) / 1600) * (gains[Math.floor(i / 1600) + 1] - gains[Math.floor(i / 1600)])));
    };
    const measure = (a: Float32Array, b: Float32Array, filter = (x: Float32Array) => x) => {
      const [m1, m2] = twoMics(a, b, { bleedDb: 9, lagMs: 150 });
      const { g: gt } = gate(filter(m1), m2);
      const [from, to] = [1.5, 1.5 + Math.min(A.length, B.length) / SR];
      return [0, 1].map((mic) => ({ behind: gt.deficit(mic, from, to), own: gt.ownVoice(mic, from, to) }));
    };
    const loudB = lead(B.map((x) => x * 2));
    const nobody = silence(loudB.length / SR);
    const together = measure(lead(A), loudB);
    const overheard = measure(nobody, loudB)[0];
    const throughFilter = measure(nobody, loudB, filtered)[0];
    const show = (x: { behind: number, own: number }) => `${x.behind.toFixed(1)} dB behind, stands out ${x.own.toFixed(2)}`;
    t.check('UNIT-GATE-12', 'two people at once, the one on mic 2 6 dB louder: mic 1 is as far behind as a mic that only overhears (over 4 dB), but its own person\'s speech stands out from what mic 2 heard (over 1), and so does mic 2\'s; with nobody on mic 1, what it overhears does not; with no speech there is no answer',
      together[0].behind > 4 && together.every((x) => x.own > 1) && overheard.behind > 4 && overheard.own < 1 && Number.isNaN(measure(silence(9), silence(9))[0].own),
      `at once: mic 1 ${show(together[0])}; mic 2 ${show(together[1])}. Mic 1 with nobody on it: ${show(overheard)}`);
    t.check('UNIT-GATE-13', 'the same with nobody on mic 1 and a noise filter in it, which takes away part of what it overhears, now more, now less: that does not stand out either',
      throughFilter.own < 1, show(throughFilter));
  }
  // A mic chosen in the middle of a lively meeting (Add a microphone) has no noise level until somebody pauses. It
  // counted as almost silent (-66 dBFS) beside mics measured at their real noise, so it looked ~15 dB clearer than it
  // was and what it overheard passed as its own speech. Frames made by hand: levels in dBFS, 32 ms each.
  {
    const lvl = (dbfs: number) => 10 ** (dbfs / 20);
    let index = 0;
    const push = (gt: CrosstalkGate, levels: number[], loud: boolean[]) => gt.push(levels.map((dbfs, mic) => ({ samples: new Float32Array(0), level: lvl(dbfs), loud: loud[mic], index })) as any);
    const kept = (gt: CrosstalkGate, n: number, levels: number[], loud: boolean[]) => {
      const out = levels.map(() => 0);
      for (let i = 0; i < n; i++) {
        const decided = push(gt, levels, loud);
        index++;
        decided?.forEach((f: any, mic: number) => (out[mic] += Number(f.loud)));
      }
      gt.drain().forEach((frames) => frames.forEach((f, mic) => (out[mic] += Number(f.loud))));
      return out;
    };
    const two = new CrosstalkGate(2, config.crosstalkDb);
    kept(two, 60, [-50, -46], [false, false]); // a quiet moment: mics 1 and 2 learn their noise
    const none = new CrosstalkGate(3, config.crosstalkDb);
    const three = new CrosstalkGate(3, config.crosstalkDb, two.floors); // as the session builds it when a third mic is chosen
    const assumed = [three.floorDb(0), three.floorDb(1), three.floorDb(2)].map(Math.round);
    // Mic 1's person talks (-20 dBFS on their mic); mics 2 and 3 hear them 12 dB down, and every detector hears speech.
    const overheard = kept(three, 100, [-20, -32, -32], [true, true, true]);
    // Then the new mic's own person, with nobody having paused: the others hear them 12 dB down. (Mic 1 keeps its
    // first 0.1 s: a mic's own level is taken over the syllable around a moment, and its person had just stopped.)
    const own = kept(three, 100, [-32, -32, -20], [true, true, true]);
    const unmeasured = !three.floors[2].learned;
    kept(three, 60, [-50, -46, -60], [false, false, false]); // the first quiet moment: mic 3 gets its own level
    t.check('UNIT-GATE-08', 'a mic with no noise level yet, beside two that have theirs (-50 and -46 dBFS), counts as noisy as they are, not as almost silent: it keeps nothing of mic 1\'s person 12 dB down, all of its own person\'s speech, and has its own level after the first quiet moment; with no mic measured, all count the same',
      assumed.join() === '-50,-46,-50' && overheard[0] === 100 && overheard[1] === 0 && overheard[2] === 0 && own[2] === 100 && own[0] <= 3 && own[1] === 0 && unmeasured
        && three.floors[2].learned && Math.round(three.floorDb(2)) === -60 && new Set([0, 1, 2].map((mic) => none.floorDb(mic))).size === 1,
      `assumed noise ${assumed.join(', ')} dBFS; mic 1's person: kept ${overheard.join(', ')} of 100 frames; mic 3's person: kept ${own.join(', ')}; after a quiet moment mic 3 ${Math.round(three.floorDb(2))} dBFS`);
    // The other way round (found by the review of that fix): a quiet mic, with low gain or noise cancelling, added
    // beside noisier ones. Counted as noisy as they are, its own person at -42 dBFS was 8 dB above that, under the 10 dB
    // a mic's speech must have, and nothing they said was kept until the whole room paused. But a mic's noise is no
    // louder than its quietest frames, and between two syllables it falls to its own noise (-62 dBFS here). Three such
    // frames are believed, not one: see UNIT-GATE-10.
    const low = new CrosstalkGate(3, config.crosstalkDb, two.floors);
    // One frame in six is between two syllables. The first half second after the mics changed is no evidence (SETTLE),
    // so the third quiet frame the gate believes is the sentence's fifth, 0.93 s in (frame 29): from there on every
    // frame of the person's speech must be kept; before it the mic still counts as noisy as the others.
    const BELIEVED = 30;
    const early = { said: 0, kept: 0 };
    const late = { said: 0, kept: 0 };
    let decidedAt = 0; // decisions come in the order of the frames, HOLD frames late
    let guessed = NaN; // what the mic's noise counts as in mid-sentence, with no level learned
    const count = (frames: any) => {
      const part = decidedAt < BELIEVED ? early : late;
      if (decidedAt++ % 6 === 5) return;
      part.said++;
      part.kept += Number(frames[2].loud);
    };
    for (let i = 0; i < 120; i++) {
      const gap = i % 6 === 5;
      const decided = push(low, [-50, -46, gap ? -62 : -42], [false, false, !gap]); // mics 1 and 2 hear only their noise
      index++;
      if (decided) count(decided);
      if (i === 63 && !low.floors[2].learned) guessed = Math.round(low.floorDb(2));
    }
    low.drain().forEach(count);
    t.check('UNIT-GATE-09', 'a quiet mic with no noise level yet, beside two noisier ones (-50 and -46 dBFS): its person at -42 dBFS is kept from its third quiet frame on (-62 dBFS, between two syllables, a second into the sentence), because its noise counts as no louder than its own quietest frames; until then it counts as noisy as the others',
      guessed === -62 && late.said === 75 && late.kept === late.said && early.kept <= 3,
      `from the third quiet frame on: kept ${late.kept} of ${late.said} frames of its person; in the second before it ${early.kept} of ${early.said}; in mid-sentence, with no level learned, its noise counted as ${guessed} dBFS (the others' median: -50)`);
    // What must not count as a mic's quietest frame (found by the second review): the frame in which it is unmuted, or
    // plugged back in, is part silence, and one odd frame is no evidence. Mic 3 is muted from Start (digital silence),
    // so it never learned its noise; it is unmuted while mic 1's person talks, with a first frame 10 dB under its real
    // noise and two more odd frames later; it hears that person 12 dB down, as mic 2 does.
    const muted = new CrosstalkGate(3, config.crosstalkDb, two.floors);
    let overheardMuted = 0;
    let talked = 0;
    const count3 = (frames: any) => (overheardMuted += Number(frames[2].loud));
    for (let i = 0; i < 160; i++) {
      const off = i < 40; // muted in the page: no signal at all
      const odd = i === 40 || i === 70 || i === 100; // the unmute frame, part silence; later two frames that dip
      const decided = push(muted, [-20, -32, off ? -200 : odd ? -60 : -32], [true, true, !off && !odd]);
      index++;
      talked += Number(!off && !odd);
      if (decided) count3(decided);
    }
    muted.drain().forEach(count3);
    const counted = Math.round(muted.floorDb(2));
    t.check('UNIT-GATE-10', 'a mic muted from Start and unmuted while another person talks: the frame in which it is unmuted (part silence) and two odd quiet frames are not taken for its noise, so it still counts as noisy as the others and keeps nothing of what it overhears',
      counted === -50 && overheardMuted === 0, `its noise counted as ${counted} dBFS (the others' median -50; the odd frames were at -60); kept ${overheardMuted} of ${talked} frames of mic 1's person`);

    // Two people at once, heard by a mic that is neither's (found by SCN-11 on the real model): table mics, each
    // person 6 dB down on the other mics. The people on mics 2 and 3 talk together at -20 dBFS: mic 1 hears the sum of
    // both, -23 dBFS, only 4 dB under what each of their own mics hears (-19 dBFS with the other person in it). A
    // whole sentence must be more than half of Mic separation behind (4 dB) to be someone else's, so mic 1's jumble
    // of both was transcribed. The two clearer mics count together: 7 dB. A person alone, and the two who talk,
    // measure as before.
    const sec = (frame: number) => frame * 0.032;
    const table = new CrosstalkGate(3, config.crosstalkDb);
    kept(table, 60, [-50, -50, -50], [false, false, false]); // a quiet moment: every mic learns its noise
    const mix = (...parts: number[]) => 10 * Math.log10(parts.reduce((sum, dbfs) => sum + 10 ** (dbfs / 10), 0));
    const span = (levels: number[]): [number, number] => {
      const from = index;
      kept(table, 100, levels, [true, true, true]);
      kept(table, 30, [-50, -50, -50], [false, false, false]);
      return [sec(from), sec(from + 100)];
    };
    const atOnce = span([mix(-26, -26), mix(-20, -26), mix(-26, -20)]); // the people on mics 2 and 3 together
    const softer = span([mix(-26, -29), mix(-20, -29), mix(-26, -23)]); // the same, mic 3's person 3 dB softer
    const alone = span([-26, -20, -26]); // mic 2's person alone
    const behind = (mic: number, [from, to]: [number, number]) => table.deficit(mic, from, to);
    const limit = config.crosstalkDb * 0.5;
    const d = { third: behind(0, atOnce), talkers: [behind(1, atOnce), behind(2, atOnce)], thirdSofter: behind(0, softer), softTalker: behind(2, softer), copies: [behind(0, alone), behind(2, alone)], alone: behind(1, alone) };
    t.check('UNIT-GATE-11', 'two people at once on table mics (6 dB down on the others), heard by a third mic: the two mics that hear the moment more clearly count together, so the third mic is 7 dB behind, over the 4 dB that make a sentence someone else\'s (behind each of them alone: 4 dB); the two who talk are not behind, the softer of two by what the other is louder; a person alone measures as before on every mic',
      d.third > 6.5 && d.third < 7.5 && d.talkers.every((x) => Math.abs(x) < 0.2) && d.thirdSofter > limit + 2 && d.softTalker > 1.2 && d.softTalker < 2.2
        && d.copies.every((x) => Math.abs(x - 6) < 0.3) && Math.abs(d.alone + 6) < 0.3,
      `together: the third mic ${d.third.toFixed(1)} dB behind, the talkers ${d.talkers.map((x) => x.toFixed(1)).join(', ')}; one 3 dB softer: the third mic ${d.thirdSofter.toFixed(1)}, the softer talker ${d.softTalker.toFixed(1)}; `
        + `a person alone: the other mics ${d.copies.map((x) => x.toFixed(1)).join(', ')}, their own ${d.alone.toFixed(1)}; the limit ${limit} dB`);

  }

  // Session with a stand-in model: same words on both mics -> one copy; different words -> both.
  // text(n, seg): what the model "hears" in the n-th sentence, seg = { mic, start, end }. mics(sec): how many mics are
  // chosen at that moment (2 when m2 is given, more with `more`: the signals of mics 3…).
  const run = async (m1: Float32Array, m2: Float32Array | null, text: (n: number, seg: any) => string, { margin = 30, saveAudio = false, more = [], mics = () => 2 + more.length, vadFor }: { margin?: number, saveAudio?: boolean, more?: Float32Array[], mics?: (sec: number) => number, vadFor?: (conf: Config) => (mic: number) => VadConfig } = {}) => {
    const sent: any[] = [];
    const out = scratch('session');
    const conf = { ...structuredClone(config), transcriptsDir: out, crosstalkDb: margin };
    let calls = 0;
    let session: Session | null = null;
    const stub = { supportsPrompt: false, avgMs: 10, busy: false, tryTranscribe: () => null,
      transcribe: async () => ({ text: text(++calls, [...(session as Session).transcribing.values()].at(-1)), model: 'stub', ms: 1 }) }; // called once the session exists
    session = new Session({ send: (m) => sent.push(m), transcriber: stub, config: conf, ...(vadFor && { vadFor: vadFor(conf) }) });
    session.setOptions({ saveAudio });
    const signals = [m1, m2, ...more];
    const n = Math.min(...signals.map((m) => m?.length ?? Infinity));
    for (let i = 0; i < n; i += 1600) {
      const len = Math.min(1600, n - i);
      if (!m2) {
        session.audio(m1.subarray(i, i + len));
        continue;
      }
      const count = mics(i / SR);
      const frame = new Float32Array(count * len);
      signals.slice(0, count).forEach((m, k) => frame.set((m as Float32Array).subarray(i, i + len), k * len)); // count mics have a signal
      session.audio(frame, count);
    }
    session.flush(); // Stop: finish what is being said, then the connection closes
    await sleep(200);
    session.close();
    const files = fs.existsSync(out) ? fs.readdirSync(out) : [];
    const txt = files.find((f) => f.endsWith('.txt'));
    return { finals: sent.filter((m) => m.type === 'final' && m.text), sent, files, text: txt ? fs.readFileSync(path.join(out, txt), 'utf8') : '' };
  };
  // Bleed loud enough to pass the gate (margin 30 dB), and the model "hears" the same words on both mics.
  const bleed = twoMics(lead(A), quietMic, { bleedDb: 6 });
  let s = await run(...bleed, () => 'munții carpați frumoși astăzi');
  t.check('UNIT-SESS-01', 'same words on both mics at once: only the clearer mic keeps them',
    s.finals.length >= 1 && s.finals.every((f) => f.mic === 0), s.finals.map((f) => `mic${f.mic + 1}`).join(' '));
  // Two people at once, and mic 2, clearer all the while, writes some words of both: mic 1's own sentence is no copy of that.
  const mixed = (n: number, seg: any) => (seg.mic === 0 ? 'munții carpați frumoși astăzi' : 'munții ploaia carpați cabana frumoși două astăzi zile');
  s = await run(...twoMics(lead(A), lead(B), { bleedDb: 6, gain2Db: 6 }), mixed);
  t.check('UNIT-SESS-37', 'two people at once, the clearer mic\'s line has the words of both: the other person\'s own line stays, though all its words are in that line',
    s.finals.some((f) => f.mic === 0) && s.finals.some((f) => f.mic === 1), s.finals.map((f) => `mic${f.mic + 1} "${f.text}"`).join(' | '));
  // Start while two people talk, Stop before the detector notices them, Start again (the robot user, UI-ROBOT-03).
  const restarted = async (from: number, sec: number) => {
    const sent: any[] = [];
    const stub = { supportsPrompt: false, avgMs: 10, busy: false, tryTranscribe: () => null, transcribe: async () => ({ text: 'ceva text aici', model: 'stub', ms: 1 }) };
    const session = new Session({ send: (m) => sent.push(m), transcriber: stub, config: { ...structuredClone(config), transcriptsDir: scratch('again') } });
    const talk = (start: number, end: number) => {
      for (let i = Math.round(start * SR); i + 1600 <= end * SR; i += 1600) {
        const chunk = new Float32Array(3200);
        [A, B].forEach((voice, mic) => chunk.set(voice.subarray(i, i + 1600), mic * 1600));
        session.audio(chunk, 2);
      }
      session.flush();
    };
    talk(from, from + sec);
    await sleep(50);
    const before = sent.length;
    talk(0, 6.8);
    await sleep(50);
    session.close();
    return [0, 1].map((mic) => sent.slice(before).filter((m) => m.type === 'final' && m.mic === mic).reduce((sum, m) => sum + m.end - m.start, 0));
  };
  const seconds = (runs: number[][]) => runs.map((mics) => mics.map((sec, mic) => `mic${mic + 1} ${sec.toFixed(1)} s`).join(', ')).join('; ');
  const again = [await restarted(1.2, 0.1), await restarted(1.2, 0.2)];
  t.check('UNIT-SESS-38', 'Start while two people talk, Stop 0.1 or 0.2 s later, Start again: what they say then is all written, their speech is not taken for the mics\' noise',
    again.every(([one, two]) => one > 5 && two > 4.5), seconds(again));
  // Longer recordings, begun where the detector takes more than HOLD frames to notice that somebody is talking.
  const longer = [await restarted(0.6, 0.5), await restarted(0.6, 2), await restarted(0.9, 0.5), await restarted(0.9, 2)];
  t.check('UNIT-SESS-39', 'the same with a first recording of 0.5 and 2 s that begins in the middle of a word, which the detector notices late: the first moments of it are not taken for the mics\' noise',
    longer.every(([one, two]) => one > 5 && two > 4.5), seconds(longer));
  s = await run(...twoMics(lead(A), lead(B), { bleedDb: 12 }), (n) => `cuvântul${'abcdefghij'[n % 10]} altceva${'abcdefghij'[n % 10]} mereu${'abcdefghij'[n % 10]}`);
  const mics = new Set(s.finals.map((f) => f.mic));
  t.check('UNIT-SESS-02', 'different words at the same time: both mics keep their sentences', mics.has(0) && mics.has(1), s.finals.map((f) => `mic${f.mic + 1}`).join(' '));
  const ids = s.sent.filter((m) => m.type === 'vad' && m.speaking).map((m) => m.id);
  t.check('UNIT-SESS-03', 'sentence ids are shared by the mics and unique', new Set(ids).size === ids.length && ids.every((id, i) => i === 0 || id > ids[i - 1]), ids.join(','));
  const [same] = twoMics(lead(A), quietMic, { bleedDb: 60 });
  s = await run(same, same, () => 'munții carpați frumoși astăzi');
  t.check('UNIT-SESS-04', 'identical audio on two mics (same mic picked twice): one copy, on mic 1',
    s.finals.length >= 1 && s.finals.every((f) => f.mic === 0), s.finals.map((f) => `mic${f.mic + 1}`).join(' '));
  s = await run(...twoMics(lead(A), lead(B), { bleedDb: 12 }), (n) => `fraza${n} numărul${n} unu`, { saveAudio: true });
  const one = await run(A, null, () => 'o propoziție simplă aici', { saveAudio: true });
  t.check('UNIT-SESS-05', 'files: one WAV per mic and "Mic N:" lines with two mics; plain with one',
    s.files.filter((f) => /-mic[12]\.wav$/.test(f)).length === 2 && /^\[\d\d:\d\d\] Mic [12]: /m.test(s.text)
      && one.files.some((f) => /\d\.wav$/.test(f)) && /^\[\d\d:\d\d\] o propoziție/m.test(one.text),
    `${s.files.join(', ')} | ${one.files.join(', ')}`);

  // UNIT-MICSET-01: each mic its own pause (per-mic profiles). Both people say two sentences 1 s apart, A then B, one
  // after the other (A's own sentence has a 1.7 s pause too); the mic whose profile waits 3 s before a sentence ends
  // makes one line of it all, the other mic keeps the room's 0.7 s and its three lines, as with shared settings. The
  // gate counts a soft restart as part of the pause, so a pause of 1.5 s does not yet join them here.
  const said = concat(A, silence(1), B);
  const both = twoMics(lead(concat(said, silence(2 + said.length / SR))), concat(silence(3.5 + said.length / SR), said, silence(1)), { bleedDb: 12 });
  const longPauseOn = (who: number) => (conf: Config) => {
    const own = vadWith(conf.vad, { ...micTuningFrom(conf), silenceMs: 3000 });
    return (mic: number) => (mic === who ? own : conf.vad);
  };
  const perMic = (r: Awaited<ReturnType<typeof run>>) => [0, 1].map((mic) => r.finals.filter((f) => f.mic === mic).length);
  const sharedLines = perMic(await run(...both, (n) => `fraza${n} numărul${n} unu`, { margin: config.crosstalkDb }));
  const onMic1 = perMic(await run(...both, (n) => `fraza${n} numărul${n} unu`, { margin: config.crosstalkDb, vadFor: longPauseOn(0) }));
  const onMic2 = perMic(await run(...both, (n) => `fraza${n} numărul${n} unu`, { margin: config.crosstalkDb, vadFor: longPauseOn(1) }));
  t.check('UNIT-MICSET-01', 'each mic its own pause: the mic whose profile waits 3 s makes one line of its person\'s two sentences, the other mic keeps the room\'s 0.7 s and its three lines, as with shared settings; the profile on the other mic swaps them',
    sharedLines.join() === '3,3' && onMic1.join() === '1,3' && onMic2.join() === '3,1',
    `lines per mic: shared ${sharedLines.join('/')}, 3 s pause on mic 1 ${onMic1.join('/')}, on mic 2 ${onMic2.join('/')}`);

  // UNIT-MICSET-03: the cross-mic copy check when the mics cut sentences differently. Only Mic 1's person talks (the two
  // sentences above); Mic 2 hears them 6 dB down, and a 30 dB margin lets that through the gate, as in UNIT-SESS-01. The
  // stand-in model writes the words said in a line's time, so a line on Mic 2 has the same words as Mic 1's line or
  // lines over it, cut elsewhere. With the 3 s pause on either mic, one mic has one long line and the other pieces.
  const bySpan = (() => {
    const at: { w: string; t: number }[] = [];
    for (let k = 0, t = 1.6; t < 1.5 + said.length / SR; k++, t += 0.4) at.push({ w: `vorba${String.fromCharCode(97 + (k % 26))}${String.fromCharCode(97 + Math.floor(k / 26))}`, t });
    return (_n: number, seg: { start: number; end: number }) => at.filter(({ t }) => t >= seg.start && t < seg.end).map(({ w }) => w).join(' ') || 'vorbazz';
  })();
  const echo = twoMics(lead(concat(said, silence(1))), silence(2.5 + said.length / SR), { bleedDb: 6 });
  const echoes: number[][] = [];
  for (const who of [null, 0, 1]) echoes.push(perMic(await run(...echo, bySpan, who === null ? {} : { vadFor: longPauseOn(who) })));
  const [echoShared, echoOn1, echoOn2] = echoes;
  t.check('UNIT-MICSET-03', 'the copy check when the mics cut sentences differently: only Mic 1\'s person talks, loud on Mic 2 too; with the 3 s pause on Mic 1 (one long line, Mic 2 in pieces) or on Mic 2 (Mic 1 in pieces, one long copy on Mic 2), every line stays on Mic 1 and none on Mic 2, as with shared settings',
    echoShared[0] > 0 && echoShared[1] === 0 && echoOn1[0] === 1 && echoOn1[1] === 0 && echoOn2[0] === echoShared[0] && echoOn2[1] === 0,
    `lines on Mic 1/Mic 2: shared ${echoShared.join('/')}, 3 s pause on Mic 1 ${echoOn1.join('/')}, on Mic 2 ${echoOn2.join('/')}`);

  // UNIT-MICMODEL-01/02: each mic its own model (transcriberFor). Stand-in models that write their name in every line
  // and count their live guesses; the audio goes in without waiting, so a model asked for a guess stays busy with it.
  const twoModels = async (m1: Float32Array, m2: Float32Array, says: (model: string, mic: number) => string, own: boolean) => {
    const sent: any[] = [];
    const conf = { ...structuredClone(config), transcriptsDir: scratch('session-models'), crosstalkDb: 30 };
    const guesses: Record<string, number> = {};
    const calls: Record<string, number> = {};
    let session: Session | null = null;
    const model = (name: string) => {
      let busy = false;
      return { supportsPrompt: false, avgMs: 10,
        tryTranscribe: () => {
          if (busy) return null;
          busy = true;
          guesses[name] = (guesses[name] ?? 0) + 1;
          return sleep(5).then(() => ({ text: `${name} ghicește` })).finally(() => (busy = false));
        },
        transcribe: async () => {
          calls[name] = (calls[name] ?? 0) + 1;
          return { text: says(name, [...(session as Session).transcribing.values()].at(-1)?.mic ?? -1), model: name, ms: 1 };
        } };
    };
    const first = model('unu');
    const second = own ? model('doi') : first;
    session = new Session({ send: (m) => sent.push(m), transcriber: first, config: conf, transcriberFor: (mic) => (mic === 0 ? first : second) });
    const n = Math.min(m1.length, m2.length);
    for (let i = 0; i < n; i += 1600) {
      const len = Math.min(1600, n - i);
      const frame = new Float32Array(2 * len);
      frame.set(m1.subarray(i, i + len));
      frame.set(m2.subarray(i, i + len), len);
      session.audio(frame, 2);
    }
    session.flush();
    await sleep(200);
    session.close();
    return { finals: sent.filter((m) => m.type === 'final' && m.text), guesses, calls };
  };
  const talk = twoMics(lead(A), lead(B), { bleedDb: 12 });
  const sharedModel = await twoModels(...talk, (name, mic) => `fraza${mic} spusă${mic} acum`, false);
  const ownModels = await twoModels(...talk, (name, mic) => `fraza${mic} spusă${mic} acum`, true);
  const byMic = (r: Awaited<ReturnType<typeof twoModels>>) => [0, 1].map((mic) => [...new Set(r.finals.filter((f) => f.mic === mic).map((f) => f.model))].join('+')).join(' / ');
  t.check('UNIT-MICMODEL-01', 'two people at once, each mic its own model: every line of Mic 1 comes from its model and every line of Mic 2 from the other; both mics keep their lines',
    byMic(ownModels) === 'unu / doi' && byMic(sharedModel) === 'unu / unu',
    `models by mic: own ${byMic(ownModels)}; shared ${byMic(sharedModel)}`);
  t.check('UNIT-MICMODEL-01', 'live text: with one model the two mics take turns (one guess at a time); with a model each, each mic gets its own guess at the same time',
    sharedModel.guesses.unu === 1 && ownModels.guesses.unu === 1 && ownModels.guesses.doi === 1,
    `guesses while the audio came: shared ${JSON.stringify(sharedModel.guesses)}; own ${JSON.stringify(ownModels.guesses)}`);
  // Mic 2 hears Mic 1's person 6 dB down, through the gate (30 dB margin, as UNIT-SESS-01), and its model writes the
  // same sentence a little differently: still a copy, so only Mic 1 keeps it.
  const bleedTwo = twoMics(lead(A), quietMic, { bleedDb: 6 });
  const copied = await twoModels(...bleedTwo, (name) => (name === 'unu' ? 'munții carpați frumoși astăzi' : 'munții carpați sunt frumoși azi'), true);
  t.check('UNIT-MICMODEL-02', 'the copy check across two models: Mic 2 hears Mic 1\'s person loudly and its own model writes the sentence a little differently (3 of 5 words the same): only Mic 1 keeps it',
    copied.finals.length >= 1 && copied.finals.every((f) => f.mic === 0 && f.model === 'unu') && copied.calls.doi >= 1,
    `${copied.finals.map((f) => `mic${f.mic + 1} (${f.model}): ${f.text}`).join(' | ')}; sentences sent to Mic 2's model: ${copied.calls.doi ?? 0}`);

  // UNIT-MICMODEL-03: a mic's model changed between sentences (its profile's model changed mid-meeting). One mic, A
  // (two sentences), 2 s of silence, B; the first model is slow (0.3 s a sentence), so A is still being transcribed
  // when B ends on the second model, which answers at once: B's line comes first, but the .txt keeps the spoken order.
  {
    const conf = { ...structuredClone(config), transcriptsDir: scratch('session-switch') };
    const sent: any[] = [];
    const stand = (name: string, ms: number) => ({ supportsPrompt: false, avgMs: 10, tryTranscribe: () => null,
      transcribe: async () => {
        await sleep(ms);
        return { text: `${name} spune ceva aici`, model: name, ms };
      } });
    const slow = stand('unu', 300);
    const quick = stand('doi', 0);
    let current = slow;
    const session = new Session({ send: (msg) => sent.push(msg), transcriber: slow, config: conf, transcriberFor: () => current });
    const audio = concat(lead(A), silence(2), B, silence(1));
    const switchAt = (1.5 + A.length / SR + 1) * SR; // in the silence between the two
    for (let i = 0; i < audio.length; i += 1600) {
      if (i >= switchAt) current = quick;
      session.audio(audio.subarray(i, Math.min(audio.length, i + 1600)));
    }
    session.flush();
    await sleep(600);
    session.close();
    const lines = sent.filter((msg) => msg.type === 'final' && msg.text);
    const before = lines.filter((l) => l.end * SR < switchAt);
    const after = lines.filter((l) => l.end * SR >= switchAt);
    const txt = fs.readdirSync(conf.transcriptsDir).filter((f) => f.endsWith('.txt')).map((f) => fs.readFileSync(path.join(conf.transcriptsDir, f), 'utf8')).join('');
    const said = txt.split('\n').filter(Boolean).map((l) => l.replace(/^\[[\d:]+\] /, '').split(' ')[0]);
    const spoken = [...lines].sort((a, b) => a.start - b.start).map((l) => l.model);
    t.check('UNIT-MICMODEL-03', 'a mic\'s model changed between sentences, the first model slower: the sentences said before the change come from the first model, the one after from the new one (and arrives first); the .txt keeps the order they were said in',
      before.length >= 1 && after.length >= 1 && before.every((l) => l.model === 'unu') && after.every((l) => l.model === 'doi')
        && lines[0].model === 'doi' && said.join() === spoken.join(),
      `arrived ${lines.map((l) => `#${l.id} ${l.model}`).join(', ')}; .txt ${said.join(', ')}`);
  }

  // Issue #3. On some sounds the far mic hears the other person only ~6 dB less clearly, so a stretch of their speech
  // gets through the gate there; the model writes it as other words, so the duplicate check cannot catch it.
  const SENTENCE = 'Munții Carpați sunt frumoși toamna, iar pădurile lor ascund multe animale sălbatice rare.';
  const [near, far] = twoMics(lead(A), quietMic, { bleedDb: 12, lagMs: 150 });
  s = await run(near, louder(far, 3, 3.8, 6), (n, seg) => (seg.mic === 0 ? SENTENCE : 'Bine, mulțumesc.'), { margin: config.crosstalkDb });
  t.check('UNIT-SESS-16', 'mic 2 hears 0.8 s of A only 6 dB less clearly: that stretch is not transcribed on mic 2',
    s.finals.length >= 1 && s.finals.every((f) => f.mic === 0), s.finals.map((f) => `mic${f.mic + 1}: ${f.text}`).join(' | '));
  // Issue #3. A few words of a long sentence that another mic caught, even more clearly, must not cancel the sentence.
  s = await run(near, louder(far, 3.5, 5, 16), (n, seg) => (seg.mic === 0 ? SENTENCE : 'pădurile lor ascund'), { margin: config.crosstalkDb });
  t.check('UNIT-SESS-17', 'mic 2 catches 3 words of A\'s sentence 4 dB more clearly: the whole sentence stays on mic 1',
    s.finals.some((f) => f.mic === 0 && f.text === SENTENCE), s.finals.map((f) => `mic${f.mic + 1}: ${f.text}`).join(' | '));
  // Mic 2 set to None and back (2 -> 1 -> 2 mics), and A talks the moment it is back: the gate must still know each mic's
  // noise, or the louder mic wins until the next long pause.
  const [mic1, mic2] = twoMics(concat(silence(5), A), silence(5 + A.length / SR), { bleedDb: 6, lagMs: 150, gain2Db: 12, noise2: -50 });
  s = await run(mic1, mic2, () => 'munții carpați frumoși astăzi', { margin: config.crosstalkDb, mics: (sec) => (sec >= 3 && sec < 5 ? 1 : 2) });
  t.check('UNIT-SESS-18', 'mics 2 -> 1 -> 2, A talks as mic 2 comes back (louder, noisier): A\'s sentence stays on mic 1',
    s.finals.length >= 1 && s.finals.every((f) => f.mic === 0), s.finals.map((f) => `mic${f.mic + 1} at ${f.start.toFixed(1)} s`).join(' | '));

  // Issue #44. The connection drops after 5 s of a two-mic meeting and the page resumes the transcript (D2); A talks
  // from the new connection's first moment, mic 2 louder and noisier. The new connection's gate must start with the
  // noise levels the old one learned, or (as in UNIT-GATE-05) the louder mic wins until the next long pause.
  const midMeeting = async () => {
    const out = scratch('resume-gate');
    const conf = { ...structuredClone(config), transcriptsDir: out };
    const stub = { supportsPrompt: false, avgMs: 10, busy: false, tryTranscribe: () => null,
      transcribe: async () => ({ text: 'munții carpați frumoși astăzi', model: 'stub', ms: 1 }) };
    const [m1, m2] = twoMics(concat(silence(5), A), silence(5 + A.length / SR), { bleedDb: 6, lagMs: 150, gain2Db: 12, noise2: -50 });
    const cut = 5 * SR;
    const connect = async (from: number, to: number, resume?: any) => {
      const sent: any[] = [];
      const session = new Session({ send: (m) => sent.push(m), transcriber: stub, config: conf });
      session.setOptions({ saveAudio: true });
      if (resume) session.resume(resume, []);
      const floors = session.floors.map((f) => f.learned); // what the gate starts with
      for (let i = from; i < to; i += 1600) {
        const len = Math.min(1600, to - i);
        const frame = new Float32Array(2 * len);
        frame.set(m1.subarray(i, i + len));
        frame.set(m2.subarray(i, i + len), len);
        session.audio(frame, 2);
      }
      if (resume) {
        session.flush(); // Stop, so the last sentence reaches the page before the connection closes
        await sleep(200);
      }
      session.close(); // the first connection just drops
      return { floors, name: sent.find((m) => m.type === 'file')?.name, finals: sent.filter((m) => m.type === 'final' && m.text) };
    };
    const one = await connect(0, cut);
    const two = await connect(cut, m1.length, { name: one.name, samples: cut });
    fs.rmSync(out, { recursive: true, force: true });
    return { one, two };
  };
  const mid = await midMeeting();
  t.check('UNIT-SESS-24', 'a reconnect mid-meeting, A talks at once (mic 2 louder, noisier): the resumed gate starts with both mics\' noise levels and A\'s sentence stays on mic 1',
    mid.two.name === mid.one.name && mid.two.floors.length === 2 && mid.two.floors.every(Boolean)
      && mid.two.finals.length >= 1 && mid.two.finals.every((f) => f.mic === 0),
    `noise levels at the start: ${mid.two.floors.length ? mid.two.floors.map((l, mic) => `mic ${mic + 1} ${l ? 'kept' : 'not measured'}`).join(', ') : 'none'}; `
      + `${mid.two.finals.map((f) => `mic${f.mic + 1} at ${f.start.toFixed(1)} s`).join(' | ') || 'no lines'}${mid.two.name === mid.one.name ? '' : '; a new transcript'}`);
  // Issue #47. A line waits for another mic's overlapping sentence only while that sentence could still show it to be a
  // copy (D5, #6). The stand-in model answers between two chunks, as a fast model in real time; `at` is how many
  // seconds of audio were sent when each line arrived. A says one sentence; its words are 1.5–7.5 s.
  const timed = async (m1, m2, text, { margin = config.crosstalkDb, vad = {} } = {}) => {
    const sent: any[] = [];
    const out = scratch('wait');
    const conf = { ...structuredClone(config), transcriptsDir: out, crosstalkDb: margin };
    Object.assign(conf.vad, vad);
    let session: Session | null = null;
    let at = 0;
    const stub = { supportsPrompt: false, avgMs: 10, tryTranscribe: () => null,
      transcribe: async () => ({ text: text([...(session as Session).transcribing.values()].at(-1)), model: 'stub', ms: 1 }) }; // called once the session exists
    session = new Session({ send: (m) => sent.push({ ...m, at }), transcriber: stub, config: conf });
    for (let i = 0; i + 1600 <= Math.min(m1.length, m2.length); i += 1600) {
      const frame = new Float32Array(3200);
      frame.set(m1.subarray(i, i + 1600));
      frame.set(m2.subarray(i, i + 1600), 1600);
      at = (i + 1600) / SR;
      session.audio(frame, 2);
      await sleep(0);
    }
    session.flush();
    await sleep(50);
    session.close();
    fs.rmSync(out, { recursive: true, force: true });
    return sent.filter((m) => m.type === 'final' && m.text);
  };
  const SAID_A = 'Bună ziua, mă numesc Ioana și astăzi vreau să vă povestesc despre o călătorie în munții Carpați.';
  const SAID_B = 'A fost o experiență frumoasă, deși ploaia ne-a ținut în cabană două zile. Ce părere aveți, mergem și la anul?';
  const lines = (finals) => finals.map((f) => `mic${f.mic + 1} "${f.text.slice(0, 24)}" at ${f.at.toFixed(1)} s`).join(' | ') || 'none';
  // B says a word (0.6 s) in the middle of A's sentence; the model writes "Da.". One word can never be a copy.
  let w = await timed(...twoMics(lead(A), concat(silence(4.5), B.subarray(0, Math.round(0.6 * SR))), { lagMs: 150 }),
    (seg) => (seg.mic === 0 ? SAID_A : 'Da.'));
  let reply = w.find((f) => f.mic === 1);
  t.check('UNIT-WAIT-01', 'B says "Da." in the middle of A\'s sentence: the line comes at once, before A has finished (it used to wait for A\'s whole sentence)',
    reply?.text === 'Da.' && reply.at < 8.3 && w.some((f) => f.mic === 0 && f.text === SAID_A), lines(w));
  // B starts 1 s before A has finished (A's words end at 7.5 s, B's start at 6.5 s) and talks on for 8 s: A's line must
  // not wait for B's sentence, which mic 2 heard more clearly only at A's very end.
  w = await timed(...twoMics(lead(A), concat(silence(5.9), B), { lagMs: 150 }), (seg) => (seg.mic === 0 ? SAID_A : SAID_B));
  const first = w.find((f) => f.mic === 0);
  t.check('UNIT-WAIT-02', 'B starts talking 1 s before A has finished: A\'s line comes when A has finished, before B\'s (it used to wait for B\'s sentence)',
    first?.text === SAID_A && first.at < 9.5 && first === w[0] && w.some((f) => f.mic === 1 && f.text === SAID_B), lines(w));
  // The wait itself stays where it matters: mic 2 picks up the first 3.5 s of A, 6 dB less clearly, and that part ends
  // before A's sentence does. It must still wait for A's line, and is then dropped as a copy.
  const [whole] = twoMics(lead(A), silence(1.5 + A.length / SR), { bleedDb: 6 });
  const [, part] = twoMics(lead(A.subarray(0, Math.round(3.5 * SR))), silence(1.5 + A.length / SR), { bleedDb: 6 });
  w = await timed(whole, part, (seg) => (seg.mic === 0 ? SAID_A : 'Bună ziua, mă numesc Ioana și astăzi vreau'), { margin: 30 });
  t.check('UNIT-WAIT-03', 'mic 2 picks up the start of A\'s sentence and finishes first: it still waits for mic 1\'s line and is dropped as a copy',
    w.length === 1 && w[0].mic === 0 && w[0].text === SAID_A, lines(w));

  // Issue #46. With three mics the last word of a sentence ("curățenie.", "în octombrie.") reaches the two far mics
  // only ~3 dB less clearly than the near one: the far mics' detector and gate keep it, the whole-sentence check lets it
  // through (under half of "Mic separation"), and one word in common was too few for the duplicate check.
  const spans = (r) => r.finals.map((f) => `mic${f.mic + 1} ${f.start.toFixed(1)}–${f.end.toFixed(1)} s: ${f.text}`).join(' | ');
  const [mic3, far1] = twoMics(lead(A), quietMic, { bleedDb: 12 });
  const [, far2] = twoMics(lead(A), quietMic, { bleedDb: 12, seed: 11 });
  const lastWord: [number, number] = [1.5 + 5.45, 1.5 + 6]; // A's last word, in session seconds
  s = await run(louder(far1, ...lastWord, 9), louder(far2, ...lastWord, 9), (n, seg) => (seg.mic === 2 ? SENTENCE : 'rare.'),
    { margin: config.crosstalkDb, more: [mic3] });
  t.check('UNIT-TAIL-01', 'three mics, only the person on mic 3 talks, mics 1 and 2 hear the last word 3 dB less clearly: no line on mics 1 and 2',
    s.finals.some((f) => f.mic === 2 && f.text === SENTENCE) && s.finals.every((f) => f.mic === 2), spans(s));
  // Four mics, the limit (MAX_MICS, 4 by default since 2026-12-19): the person on mic 4 talks and the other three hear
  // them 12 dB less clearly, each with noise of its own.
  const [mic4, far4a] = twoMics(lead(A), quietMic, { bleedDb: 12 });
  const [, far4b] = twoMics(lead(A), quietMic, { bleedDb: 12, seed: 11 });
  const [, far4c] = twoMics(lead(A), quietMic, { bleedDb: 12, seed: 23 });
  s = await run(far4a, far4b, (n, seg) => (seg.mic === 3 ? SENTENCE : 'altceva aici'), { margin: config.crosstalkDb, more: [far4c, mic4] });
  t.check('UNIT-SESS-25', 'four mics, only the person on mic 4 talks, the other three hear them 12 dB less clearly: the line is on mic 4 and nowhere else',
    s.finals.some((f) => f.mic === 3 && f.text === SENTENCE) && s.finals.every((f) => f.mic === 3), spans(s));
  // Two people, on mics 2 and 4 of four, one after the other: each line on its speaker's mic.
  // Mics 1 and 3 are on the table between them and hear both, 14 dB less clearly.
  const turnA = concat(lead(A), silence(1 + B.length / SR));
  const turnB = concat(silence(1.5 + A.length / SR + 1), B);
  const bothTurns = Float32Array.from(turnA, (x, i) => x + turnB[i]);
  const [turn2, turn4] = twoMics(turnA, turnB, { bleedDb: 14 });
  const [turn1] = twoMics(silence(bothTurns.length / SR), bothTurns, { bleedDb: 14, seed: 11 });
  const [turn3] = twoMics(silence(bothTurns.length / SR), bothTurns, { bleedDb: 14, seed: 23 });
  s = await run(turn1, turn2, (n, seg) => `fraza${n} mic${seg.mic + 1}`, { margin: config.crosstalkDb, more: [turn3, turn4] });
  const turns = s.finals.map((f) => f.mic + 1);
  t.check('UNIT-SESS-26', 'four mics, the people on mics 2 and 4 talk in turn: lines on mics 2 and 4 only, mic 2\'s first',
    turns.includes(2) && turns.includes(4) && turns.every((m) => m === 2 || m === 4) && turns.indexOf(2) < turns.indexOf(4), spans(s));
  // The four-mic room of the other suites (meeting.ts: fourMicRoom(), every mic with its own lag, gain and noise, the
  // other three people 12 dB down through the room), frame by frame as the page sends it. The stand-in model writes
  // the words heard for most of a line's time on that line's mic, as a model that hears the bleed would: the mic's own
  // person counts four times (12 dB) as much as someone it overhears.
  const playRoom = async (m: any, { ownWords = false, jumble = false, noiseDb = -Infinity, lost = [], onFrame = () => {} }: { ownWords?: boolean, jumble?: boolean, noiseDb?: number, lost?: { mic: number, from: number, to: number }[], onFrame?: (i: number, session: Session) => void } = {}) => {
    const sent: any[] = [];
    const out = scratch('session-room');
    const items = truth(m);
    let session: Session | null = null;
    const hears = (seg: { mic: number, start: number, end: number }) => {
      const share = (u: any) => Math.max(0, Math.min(u.at[seg.mic][1], seg.end) - Math.max(u.at[seg.mic][0], seg.start)) * (u.home === seg.mic ? 4 : 1);
      const [most, next] = [...items].sort((a, b) => share(b) - share(a));
      if (!(share(most) > 0)) return 'altceva aici';
      // jumble: two people at once on a mic that is neither's. A real model writes some words of each sentence and
      // some of neither, so no line elsewhere has half of its words and the copy check does not find it.
      if (jumble && next && most.home !== seg.mic && next.home !== seg.mic && share(next) >= 0.3 * (seg.end - seg.start)) {
        const [a, b] = [most.text.split(' '), next.text.split(' ')];
        return Array.from({ length: Math.max(a.length, b.length) }, (_, i) => [a[i], b[i], `vorba${i}`]).flat().filter(Boolean).join(' ');
      }
      return most.text;
    };
    let asked = 0; // ownWords: every sentence gets words no other has, so only the gate can keep a mic from what it overhears
    const stub = { supportsPrompt: false, avgMs: 10, busy: false, tryTranscribe: () => null,
      transcribe: async () => ({ text: ownWords ? `rostirea${++asked} cuvântul${asked} fraza${asked}` : hears([...(session as Session).transcribing.values()].at(-1) as any), model: 'stub', ms: 1 }) };
    session = new Session({ send: (x) => sent.push(x), transcriber: stub, config: { ...structuredClone(config), transcriptsDir: out } });
    session.setOptions({ saveAudio: true });
    const room = new Room(m);
    const sentSec = MICS.map(() => 0);
    const noise = 10 ** (noiseDb / 20) * Math.sqrt(3); // the room's own, dBFS, the same on every mic
    let seed = 11;
    for (let i = 0; i < m.chunks; i++) {
      const frame = room.frame(i); // null while the page reopens its capture
      if (!frame) continue;
      const count = new Uint32Array(frame, 0, 1)[0];
      for (let mic = 0; mic < count; mic++) sentSec[mic] += 0.1;
      const samples = new Float32Array(frame, 4);
      const each = samples.length / count;
      if (noise) for (let k = 0; k < samples.length; k++) samples[k] += noise * (2 * ((seed = (seed * 16807) % 2147483647) / 2147483647) - 1);
      for (const { mic, from, to } of lost) { // sound the computer lost on the way from a mic: digital silence instead
        const at = (sec: number) => mic * each + Math.min(each, Math.max(0, Math.round(sec * SR) - i * each));
        samples.fill(0, at(from), at(to));
      }
      session.audio(samples, count);
      onFrame(i, session);
    }
    session.flush();
    await sleep(300);
    session.close();
    const finals = sent.filter((x) => x.type === 'final' && x.text);
    const files = fs.readdirSync(out).sort();
    const wavSec = MICS.map((_, mic) => files.filter((f) => f.endsWith(`-mic${mic + 1}.wav`)).map((f) => (fs.statSync(path.join(out, f)).size - 44) / (2 * SR)));
    const txt = files.filter((f) => f.endsWith('.txt')).flatMap((f) => fs.readFileSync(path.join(out, f), 'utf8').split('\n').filter(Boolean));
    return { finals, files, sentSec, wavSec, txt, seats: seats(m, finals.map((f) => ({ mic: f.mic ?? 0, start: f.start, end: f.end, text: f.text }))) };
  };
  const wavsMatch = (r: Awaited<ReturnType<typeof playRoom>>) => r.wavSec.every((secs, mic) => secs.length === 1 && Math.abs(secs[0] - r.sentSec[mic]) < 0.15);
  const micsInTxt = (r: Awaited<ReturnType<typeof playRoom>>) => r.txt.map((l) => l.match(/^\[\d\d:\d\d\] Mic (\d): \S/)?.[1] ?? '?').join('');
  let room4 = await playRoom(fourMicRoom());
  t.check('UNIT-SESS-27', 'four people on four mics (the room of the other suites): in turn, then mics 3 and 4 at once, then mic 1: 7 lines, each on its speaker\'s mic, none twice; four WAVs as long as the audio; the .txt names the four mics',
    room4.seats.ok && room4.finals.length === FOUR_MIC_ROOM.lines && room4.seats.perMic.join() === FOUR_MIC_ROOM.perMic.join() && wavsMatch(room4) && micsInTxt(room4) === '1234341',
    `${room4.seats.detail}; WAVs ${room4.wavSec.map((x) => x.map((v) => v.toFixed(1)).join('+') || 'none').join(', ')} s of ${room4.sentSec.map((x) => x.toFixed(1)).join(', ')} s sent; .txt mics ${micsInTxt(room4)}`);
  // The fourth mic is taken out after the first turn and chosen again just before its person talks: three mics in the
  // frames meanwhile, the capture reopened twice (0.3 s without audio each time).
  room4 = await playRoom(fourMicRoom({ fourthAway: true }));
  const awaySec = FOUR_MIC_ROOM.away[1] - FOUR_MIC_ROOM.away[0];
  t.check('UNIT-SESS-28', 'the same room, the fourth mic taken out for 10 s between two turns and chosen again: the same 7 lines on the same mics; mic 4\'s WAV is one file, shorter by the time it was away',
    room4.seats.ok && room4.finals.length === FOUR_MIC_ROOM.lines && room4.seats.perMic.join() === FOUR_MIC_ROOM.perMic.join() && wavsMatch(room4)
      && Math.abs(room4.sentSec[0] - room4.sentSec[3] - (awaySec - 0.3)) < 0.15 && micsInTxt(room4) === '1234341',
    `${room4.seats.detail}; WAVs ${room4.wavSec.map((x) => x.map((v) => v.toFixed(1)).join('+') || 'none').join(', ')} s of ${room4.sentSec.map((x) => x.toFixed(1)).join(', ')} s sent; .txt mics ${micsInTxt(room4)}`);
  // Table mics: every mic hears the other three people only 6 dB down, and the mics differ in gain and noise, so some
  // hear another person almost as clearly as that person's own mic. The copies of a sentence said alone have its
  // words, and the copy check drops them; but while the people on mics 3 and 4 talk at once, mics 1 and 2 hear the sum
  // of both, and the model writes a jumble no other line has (the stand-in does as the real model did in SCN-11).
  // A computer that cannot keep up for a moment loses one mic's sound while the other mic goes on (ROOM-06 on GitHub's
  // Mac). What mic 2 overheard of the person on mic 1 then had nothing to be compared with and passed for a second person.
  {
    const [long, middle, short] = fixtureClips();
    const m = () => meetingFrom([{ person: 0, start: 3, clip: long }, { person: 1, start: 10.5, clip: middle }, { person: 0, start: 17, clip: short }], { mics: 2 });
    const played: string[] = [];
    const moments = [[4.2, 0.3], [4.2, 0.6], [6.1, 0.3], [6.1, 0.6], [7.4, 0.3], [7.4, 0.6]];
    for (const [from, sec] of moments) {
      const { seats: r } = await playRoom(m(), { ownWords: true, noiseDb: -42, lost: [{ mic: 0, from, to: from + sec }] });
      if (!r.ok) played.push(`${sec} s from ${from} s: ${r.detail}`);
    }
    t.check('UNIT-SESS-44', 'two people in turn in a noisy room, and 0.3 to 0.6 s of mic 1\'s sound lost while its person talks: nothing of what mic 2 overhears is written under mic 2',
      !played.length, played.join('; ') || `lost at ${moments.length} moments, one at a time: every line on its own mic`);
  }
  room4 = await playRoom(fourMicRoom({ bleedDb: 6 }), { jumble: true });
  const jumbles = room4.finals.filter((f: any) => /vorba\d/.test(f.text)).length;
  t.check('UNIT-SESS-35', 'four people on table mics (the other three only 6 dB down), the people on mics 3 and 4 at once: mics 1 and 2 hear the sum of both, and no jumble of the two sentences is written; the 7 lines are on their speakers\' mics, none twice',
    room4.seats.ok && room4.finals.length === FOUR_MIC_ROOM.lines && room4.seats.perMic.join() === FOUR_MIC_ROOM.perMic.join() && jumbles === 0 && micsInTxt(room4) === '1234341',
    `${room4.seats.detail}; ${jumbles} jumbled line(s); .txt mics ${micsInTxt(room4)}`);
  // Two people at once, one of them 4 dB softer, all twelve ordered pairs of the four (ROOM-22): the louder person's
  // voice reaches the softer one's mic nearly as loud as the softer one's own, so that mic hears nearly every moment
  // less clearly than the other mic does. Loudness alone took the softer person's sentence for something overheard, and
  // it was not written; but it stands out from what the other mics heard (CrosstalkGate.ownVoice).
  {
    const [long, middle] = fixtureClips();
    const softer = 10 ** (-4 / 20);
    const soft = { ...middle, samples: middle.samples.map((x) => x * softer), roomed: middle.roomed.map((x) => x * softer) };
    const pairs = [0, 1, 2, 3].flatMap((a) => [0, 1, 2, 3].filter((b) => b !== a).map((b) => [a, b]));
    const m = meetingFrom(pairs.flatMap(([a, b], i) => [{ person: a, start: 2 + 10 * i, clip: soft }, { person: b, start: 2.6 + 10 * i, clip: long }]), { mics: 4 });
    const r = await playRoom(m, { jumble: true });
    const written = pairs.map((pair, i) => pair.map((person, k) => r.finals.some((f: any) => f.mic === person && f.text === (k ? long : middle).text && f.start < 10 * (i + 1) && f.end > 2 + 10 * i)));
    t.check('UNIT-SESS-36', 'four mics, two people at once, one 4 dB softer than the other, every pair both ways: both sentences of all twelve pairs are written, each on its speaker\'s mic, and nothing anywhere else',
      r.seats.ok && written.flat().every(Boolean),
      `${written.flat().filter(Boolean).length} of 24 sentences on their speaker's mic; missing: ${pairs.flatMap((pair, i) => pair.filter((_, k) => !written[i][k]).map((person) => `mic ${person + 1}'s beside mic ${pair.find((x) => x !== person) as number + 1}'s`)).join(', ') || 'none'} (${r.seats.detail})`);
  }
  // A lively meeting, nobody pausing for longer than half a second: the last mic is taken out, and chosen again in the
  // middle of someone's sentence. People go on talking for 20 s, then its own person does. With three or four mics
  // the mic used to come back without its noise level (the gate of the mics that stayed had no place to keep it) and
  // took what it overheard for its own speech: a 17 s line of other people on mic 4, or its person's sentence glued to
  // 3 s of the one before. Both stand-in models: one that writes the words said (the copy check can help), one that
  // gives every sentence words of its own (the gate alone must do it).
  {
    const [s1, s2] = fixtureClips();
    const say = (person: number, start: number, c: any) => ({ person, start, clip: c });
    const lively = (mics: number, first: number) => meetingFrom(
      [say(0, 1.5, s1), say(1, 9.5, s2), say(0, 15.6, s1), say(0, 22.9, s1), say(mics > 3 ? 2 : 0, 30.2, s1), say(mics - 1, 37.5, s2)],
      { mics, events: [{ t: first, type: 'layout', count: mics - 1 }, { t: 16, type: 'layout', count: mics }] });
    const outcome: string[] = [];
    let allOk = true;
    let levelBack = true;
    for (const mics of [3, 4]) {
      for (const ownWords of [false, true]) {
        // The mic's noise level in the quiet before it is taken out (8.8 s) and in its first frame back (16.3 s).
        const level: number[] = [];
        const r = await playRoom(lively(mics, 9), { ownWords, onFrame: (i, session) => (i === 88 || i === 163) && level.push((session.gate as CrosstalkGate).floors[mics - 1]?.db ?? NaN) });
        allOk &&= r.seats.ok && r.seats.perMic[mics - 1] === 1;
        levelBack &&= Math.abs(level[1] - level[0]) < 1;
        outcome.push(`${mics} mics, ${ownWords ? 'words of its own' : 'the words said'}: ${r.seats.ok ? 'ok' : 'NOT ok'} (${r.seats.detail}); its noise level ${level[0]?.toFixed(0)} dB before, ${level[1]?.toFixed(0)} dB when back`);
      }
    }
    t.check('UNIT-SESS-29', 'three and four mics, the last one taken out and chosen again in the middle of a sentence, nobody pausing for 20 s: it is back with the noise level it had, gets no line of what it overhears, and its own person\'s sentence is on it, alone',
      allOk && levelBack, outcome.join('; '));
    // The same meeting where that mic was never there before (Add a microphone, mid-sentence): no level to bring back.
    const added: string[] = [];
    let addedOk = true;
    for (const mics of [3, 4]) {
      for (const ownWords of [false, true]) {
        const r = await playRoom(lively(mics, 0), { ownWords });
        addedOk &&= r.seats.ok && r.seats.perMic[mics - 1] === 1;
        added.push(`${mics - 1} mics then ${mics}, ${ownWords ? 'words of its own' : 'the words said'}: ${r.seats.ok ? 'ok' : 'NOT ok'} (${r.seats.detail})`);
      }
    }
    t.check('UNIT-SESS-30', 'a third or fourth mic added for the first time in the middle of a sentence, nobody pausing for 20 s: no line on it of what it overhears, and its own person\'s sentence is on it, alone',
      addedOk, added.join('; '));
    // The liveliest case: the mic is added in the middle of a sentence and its own person starts 0.6 s later, over the
    // others, and nobody pauses for longer than 0.1 s in the next 25 s. Every detector starts again when the mics
    // change and notices the speech late; the frames until then were learned as quiet, and one of them was all the new
    // mic had as its noise level (-22 dBFS): it heard its own person as barely above its noise, their sentences went to
    // the other mics, and it stayed so until the next pause. (With three mics, mic 2's line begins 1.3 s into the new
    // person's sentence, which it hears only 6 dB down for their mics' gains: not this fault, so only the new mic is
    // judged there.)
    const busy = (mics: number) => meetingFrom(
      [say(0, 1.5, s1), say(0, 9.0, s1), say(mics - 1, 10.6, s2), say(1, 15.9, s1), say(0, 22.8, s1), say(mics - 1, 29.7, s2)], // two people at once say different sentences
      { mics, events: [{ t: 0, type: 'layout', count: mics - 1 }, { t: 10, type: 'layout', count: mics }] });
    const busyRuns: string[] = [];
    let busyOk = true;
    for (const mics of [3, 4]) {
      for (const ownWords of [false, true]) {
        const r = await playRoom(busy(mics), { ownWords });
        busyOk &&= r.seats.unheard === 0 && r.seats.perMic[mics - 1] === 2 && (mics === 3 || r.seats.ok);
        busyRuns.push(`${mics - 1} mics then ${mics}, ${ownWords ? 'words of its own' : 'the words said'}: ${r.seats.unheard} sentence(s) not heard on their own mic, ${r.seats.perMic[mics - 1]} lines on the new mic (${r.seats.detail})`);
      }
    }
    t.check('UNIT-SESS-31', 'a third or fourth mic added in the middle of a sentence, its own person talking over the others 0.6 s later, nobody pausing for 25 s: both of that person\'s sentences are on the new mic and nowhere else',
      busyOk, busyRuns.join('; '));
  }
  // The judge itself must fail a room whose lines are on the wrong mic, or it proves nothing above: the same lines with
  // mics 3 and 4 swapped, with one line twice on another mic, with one line missing, and with a line on a fifth mic.
  {
    const m4 = fourMicRoom();
    const good = (await playRoom(m4)).finals.map((f) => ({ mic: f.mic as number, start: f.start as number, end: f.end as number, text: f.text as string }));
    const swapped = seats(m4, good.map((l) => ({ ...l, mic: l.mic === 2 ? 3 : l.mic === 3 ? 2 : l.mic })));
    const twice = seats(m4, [...good, { ...good[0], mic: 1 }]);
    const lost = seats(m4, good.slice(1));
    const fifth = seats(m4, [...good, { mic: 4, start: 22, end: 25, text: 'altceva aici' }]);
    const quiet = seats(m4, [...good, { mic: 1, start: 40.2, end: 40.9, text: 'altceva aici' }]);
    t.check('UNIT-SEATS-01', 'the four-mic room\'s judge (seats) passes its own lines and fails them with mics 3 and 4 swapped, a sentence on a second mic, a sentence missing, a line on a fifth mic, a line while nobody talks',
      seats(m4, good).ok && !swapped.ok && swapped.bad >= 4 && !twice.ok && !lost.ok && lost.unheard === 1 && !fifth.ok && fifth.bad === 1 && !quiet.ok && quiet.bad === 1,
      `swapped: ${swapped.bad} lines wrong; twice: ${twice.bad} wrong, ${twice.both} on two mics; missing: ${lost.unheard} not heard; fifth mic: ${fifth.bad} wrong; in the quiet: ${quiet.bad} wrong`);
  }
  // A mic's noise level belongs to its device, not to its place (found by the review): the page moves the mics after a
  // removed one up, and says which device each mic holds (Session.setDevices). Four devices with noise of their own,
  // nobody talking; the levels are read from the gate.
  {
    const NOISE = [-60, -52, -45, -56, 0, 0, 0, -48]; // dBFS by device number; 7 is a device nobody has seen
    let seed = 12345;
    const hiss = (dbfs: number) => {
      const amp = 10 ** (dbfs / 20) * Math.sqrt(3);
      return Float32Array.from({ length: 1600 }, () => (((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32) * 2 - 1) * amp);
    };
    const quietModel = { supportsPrompt: false, avgMs: 10, busy: false, tryTranscribe: () => null, transcribe: async () => ({ text: '', model: 'stub', ms: 1 }) };
    const fresh = () => new Session({ send: () => {}, transcriber: quietModel, config: { ...structuredClone(config), transcriptsDir: scratch('session-devices') } });
    /** `sec` of the devices' room noise, as the page sends it: a chunk of all its mics every 100 ms. */
    const feed = (session: Session, devices: number[], sec: number) => {
      for (let i = 0; i < Math.round(sec * 10); i++) {
        const chunk = new Float32Array(devices.length * 1600);
        devices.forEach((device, mic) => chunk.set(hiss(NOISE[device]), mic * 1600));
        session.audio(chunk, devices.length);
      }
    };
    const levels = (session: Session) => (session.gate as CrosstalkGate).floors.map((f) => (f.learned ? Math.round(f.db) : null));
    const near = (got: (number | null)[], devices: (number | null)[]) => got.length === devices.length && got.every((x, mic) => (devices[mic] === null ? x === null : x !== null && Math.abs(x - NOISE[devices[mic] as number]) <= 2));
    let session = fresh();
    session.setDevices([0, 1, 2, 3]);
    feed(session, [0, 1, 2, 3], 3);
    const four = levels(session);
    session.setDevices([0, 2, 3]); // Mic 2 taken out: the devices that were Mic 3 and Mic 4 are Mic 2 and Mic 3 now
    feed(session, [0, 2, 3], 0.1);
    const three = levels(session);
    session.setDevices([0, 2, 3, 1]); // the device that was Mic 2 chosen again, in the free place: Mic 4
    feed(session, [0, 2, 3, 1], 0.1);
    const back = levels(session);
    session.setDevices([0, 2, 1, 3]); // two devices change places: the same number of mics, so no new gate
    const swapped = levels(session);
    session.setDevices([0, 2, 1, 7]); // a device nobody has seen where another one was
    feed(session, [0, 2, 1, 7], 0.1);
    const unseen = levels(session);
    // A list that is none ends the list in force: the levels stay with the mics as they are, by place from there.
    const none = [[0, 0, 1, 2], [0, 1.5], ['a', 'b'], [], [-1, 0], [0, 256], 'x', null, { 0: 0 }, Array.from({ length: 300 }, (_, i) => i)];
    const forgot = none.map((bad) => {
      session.setDevices([0, 2, 1, 7]);
      session.setDevices(bad);
      return session.devices.length === 0 && String(levels(session)) === String(unseen);
    });
    session.close();
    // By place, as for a client that names no devices: the same removal gives each mic its neighbour's level.
    session = fresh();
    feed(session, [0, 1, 2, 3], 3);
    feed(session, [0, 2, 3], 0.1);
    const byPlace = levels(session);
    // The first list names the levels a connection already has, by place (a resumed transcript's, #44).
    session.setDevices([5, 6, 4]);
    const named = levels(session);
    session.setDevices([4, 6, 5]);
    const moved = levels(session);
    session.close();
    t.check('UNIT-SESS-32', 'the page says which device each mic holds: with Mic 2 of four taken out, the two after it move up with their own noise levels; the device chosen again in the free place has the level it had; two devices changing places take their levels along; a device nobody has seen starts with none; a client that names no devices keeps levels by place',
      near(four, [0, 1, 2, 3]) && near(three, [0, 2, 3]) && near(back, [0, 2, 3, 1]) && near(swapped, [0, 2, 1, 3]) && near(unseen, [0, 2, 1, null])
        && near(byPlace, [0, 1, 2]) && String(named) === String(byPlace) && String(moved) === String([...byPlace].reverse()),
      `four mics ${four.join(', ')} dB; Mic 2 out: ${three.join(', ')}; chosen again as Mic 4: ${back.join(', ')}; two change places: ${swapped.join(', ')}; an unseen device as Mic 4: ${unseen.map((x) => x ?? 'none').join(', ')}; `
        + `no devices named, Mic 2 out: ${byPlace.join(', ')}; then named: ${named.join(', ')}, first and last changing places: ${moved.join(', ')}`);
    t.check('UNIT-SESS-33', 'a list of devices that is none (a device twice, a fraction, words, an empty list, a negative number, a number of 256 or more, a word, nothing, an object, 300 devices) ends the list in force: no device is named any more and the mics keep the levels they have, by place',
      forgot.every(Boolean), `${forgot.filter(Boolean).length} of ${forgot.length} such lists: no devices named after it, levels still ${unseen.map((x) => x ?? 'none').join(', ')}`);
    // A reconnect (#44) keeps the levels by device too, also of a device that was not chosen when the connection
    // dropped (found by the second review): four mics, Mic 4 taken out, the connection drops, the page resumes its
    // transcript and Mic 4 is chosen again.
    {
      const out = scratch('session-devices-resume');
      const make = () => new Session({ send: () => {}, transcriber: quietModel, config: { ...structuredClone(config), transcriptsDir: out } });
      const first = make();
      first.setOptions({ saveAudio: true });
      first.setDevices([0, 1, 2, 3]);
      feed(first, [0, 1, 2, 3], 3);
      first.setDevices([0, 1, 2]);
      feed(first, [0, 1, 2], 0.5);
      const name = first.stamp;
      first.close();
      const next = make();
      next.resume({ name, samples: Math.round(3.5 * SR) });
      next.setDevices([0, 1, 2]);
      feed(next, [0, 1, 2], 0.1);
      const resumed = levels(next);
      next.setDevices([0, 1, 2, 3]);
      feed(next, [0, 1, 2, 3], 0.1);
      const again = levels(next);
      next.close();
      t.check('UNIT-SESS-34', 'a reconnect keeps the noise levels by device: four mics, Mic 4 taken out, the connection drops and the page resumes its transcript: the three mics have their levels at once, and Mic 4, chosen again, has the one it had before the drop',
        next.resumed && near(resumed, [0, 1, 2]) && near(again, [0, 1, 2, 3]), `resumed ${next.resumed ? name : 'NOT'}: ${resumed.map((x) => x ?? 'none').join(', ')} dB; Mic 4 chosen again: ${again.map((x) => x ?? 'none').join(', ')}`);
    }
  }
  // Issue #46. A stops, B on mic 2 goes on 0.3 s later, and mic 1 hears B's first second only 8 dB less clearly: the gate
  // lets enough of it through to keep A's sentence going, and the model wrote B's words at the end of A's line.
  const aEnd = 1.5 + 5.95; // A's speech ends here
  const bStart = aEnd + 0.3; // B's starts 0.4 s into its clip
  const [glued1, glued2] = twoMics(concat(silence(1.5), A.subarray(0, Math.round(5.95 * SR))), concat(silence(bStart - 0.4), B), { bleedDb: 12 });
  s = await run(louder(glued1, bStart, bStart + 1.2, 4), glued2, (n, seg) => `fraza${n} mic${seg.mic + 1}`, { margin: config.crosstalkDb });
  const lineA = s.finals.find((f) => f.mic === 0);
  t.check('UNIT-TAIL-02', 'B goes on 0.3 s after A stops, mic 1 hears B\'s first second 8 dB less clearly: A\'s line ends before B starts',
    lineA && lineA.end < bStart + 0.2 && s.finals.filter((f) => f.mic === 0).length === 1, spans(s));
  // Issue #46: the cut must not take the speech of someone who goes on, softly (6 dB under B), while B talks.
  const [soft1, soft2] = twoMics(lead(A.map((x) => x / 2)), concat(silence(4.5), B), { bleedDb: 12 });
  s = await run(soft1, soft2, (n, seg) => `fraza${n} mic${seg.mic + 1}`, { margin: config.crosstalkDb });
  const soft = s.finals.find((f) => f.mic === 0);
  t.check('UNIT-TAIL-03', 'A talks 6 dB softer than B, who starts 3 s into A\'s sentence: A\'s line keeps all of A\'s speech',
    soft && soft.end >= aEnd && s.finals.filter((f) => f.mic === 0).length === 1, spans(s));
  // The same at a line's start (STRESS-MIC3-01 after #124): mic 1 hears B's last second 8 dB less clearly, and A answers
  // at once with two words. The line is A's, but B's last words stood at its beginning.
  const bLen = 4.9; // B stops here, in the middle of a word
  const answer = 1.5 + bLen + 0.1;
  const [lead1, lead2] = twoMics(concat(silence(answer), A.subarray(0, Math.round(0.85 * SR)), silence(1)), concat(silence(1.5), B.subarray(0, Math.round(bLen * SR)), silence(2)), { bleedDb: 12 });
  s = await run(louder(lead1, answer - 1.2, answer - 0.05, 4), lead2, (n, seg) => `fraza${n} mic${seg.mic + 1}`, { margin: config.crosstalkDb });
  const answered = s.finals.filter((f) => f.mic === 0);
  t.check('UNIT-TAIL-04', 'mic 1 hears B\'s last second 8 dB less clearly and A answers 0.1 s after B stops, with two words: A\'s line has the answer and starts with it',
    answered.length === 1 && answered[0].start > answer - 0.2 && answered[0].start < answer + 0.2 && answered[0].end > answer + 0.5, spans(s));
  // The same with a "Da." while B talks on (STRESS-MIC3-01 again), said at four moments: too few moments of A's own voice
  // to count as a word (GLUED), so nothing was cut, and the line was a second of B's words with "Da." at its end.
  const DA = 0.15;
  const before = [4, 4.5, 5, 5.5].map((when) => {
    const { g } = gate(...twoMics(concat(silence(when), A.subarray(Math.round(1.3 * SR), Math.round((1.3 + DA) * SR)), silence(4)), lead(B), { bleedDb: 12 }));
    return when - g.ownPart(0, when - 1.2, when + DA + 0.3, 4).start;
  });
  t.check('UNIT-TAIL-06', 'A answers with 0.15 s ("Da.") while B talks on, and mic 1 has 1.2 s of B before it: those are cut off, the answer is not',
    before.every((sec) => sec >= 0 && sec < 0.5), `begins ${before.map((sec) => sec.toFixed(2)).join(', ')} s before the answer`);
  // And someone who begins softly (6 dB under B) while B still talks keeps the beginning.
  const [early1, early2] = twoMics(lead(A.map((x) => x / 2)), concat(B.subarray(0, Math.round(4.5 * SR)), silence(5)), { bleedDb: 12 });
  s = await run(early1, early2, (n, seg) => `fraza${n} mic${seg.mic + 1}`, { margin: config.crosstalkDb });
  const early = s.finals.filter((f) => f.mic === 0);
  t.check('UNIT-TAIL-05', 'A talks 6 dB softer than B and starts 3 s before B stops: A\'s line keeps all of A\'s speech',
    early.length === 1 && early[0].start < 1.8 && early[0].end >= aEnd, spans(s));

  // #46 with #47: a line of one word waits for the other mic's sentence only while it could be that sentence's last
  // word. In real time (timed), mic 2 hears A's last word 3 dB less clearly ("rare."): it must wait for A's line and be
  // dropped. B's one-word reply ("Bine.") said inside A's sentence, while A talks on, comes at once.
  w = await timed(louder(far1, ...lastWord, 9), mic3, (seg) => (seg.mic === 1 ? SENTENCE : 'rare.'));
  t.check('UNIT-WAIT-04', 'in real time, mic 1 hears A\'s last word 3 dB less clearly than mic 2: the one-word line waits for A\'s line and is dropped',
    w.length === 1 && w[0].mic === 1 && w[0].text === SENTENCE, lines(w));
  // A pause of 0.5 s ends a sentence (Settings): the reply is finished before A's sentence has gone on far enough past
  // it, so it is released only as A's speech goes on (audio() asks again).
  w = await timed(...twoMics(lead(A), concat(silence(4.5), B.subarray(0, Math.round(0.6 * SR))), { lagMs: 150 }),
    (seg) => (seg.mic === 0 ? SAID_A : 'Bine.'), { vad: { silenceMs: 500 } });
  reply = w.find((f) => f.mic === 1);
  t.check('UNIT-WAIT-05', 'B says "Bine." in the middle of A\'s sentence while A talks on (pause length 0.5 s): the one-word line comes at once, before A has finished',
    reply?.text === 'Bine.' && reply.at < 8.3 && w.some((f) => f.mic === 0 && f.text === SAID_A), lines(w));
  // A sentence's last word leaks most often when its speaker goes on with the next sentence in the same breath (0.3 s,
  // under the pause that ends a line): their line goes on long after the leaked word, which is still their last word
  // before a pause. It must wait and be dropped (it leaked when the line waited only if the other sentence stopped).
  const NEXT = 'A fost o experiență frumoasă, deși ploaia ne-a ținut în cabană două zile.';
  const [talks, hears] = twoMics(concat(silence(1.5), A.subarray(0, Math.round(5.95 * SR)), silence(0.3), B.subarray(Math.round(0.4 * SR), Math.round(4.9 * SR))),
    silence(12.5), { bleedDb: 12 });
  w = await timed(louder(hears, ...lastWord, 9), talks, (seg) => (seg.mic === 1 ? `${SENTENCE} ${NEXT}` : 'rare.'));
  t.check('UNIT-WAIT-06', 'in real time, mic 1 hears A\'s last word 3 dB less clearly, and A goes on 0.3 s later with the next sentence: the one-word line waits and is dropped',
    w.length === 1 && w[0].mic === 1 && w[0].text === `${SENTENCE} ${NEXT}`, lines(w));
}

// ---------- voice detectors are reused, not rebuilt (#4) ----------
// A Silero detector holds ~3 MB of native memory that V8 does not see, so a dropped one stayed until V8 happened to
// collect it. Detectors now go back to a pool (lib/vad.ts) when a connection closes, the mics change or the threshold
// changes. Without the fix every connection made 3 and every threshold change 2, and they stayed in memory.

// The pool's rules, with stand-ins for sherpa-onnx's detectors.
let collections = 0;
const pool = new VadPool({ create: (model, threshold) => ({ threshold, resets: 0, reset() { this.resets++; } }), collect: () => collections++ });
const [p1, p2] = [pool.acquire('m', 0.5), pool.acquire('m', 0.5)];
pool.release(p1, 'm', 0.5);
pool.release(p2, 'm', 0.5);
const reused = pool.acquire('m', 0.5) === p2 && pool.acquire('m', 0.5) === p1 && pool.created === 2 && p1.resets === 1;
[p1, p2].forEach((p) => pool.release(p, 'm', 0.5));
const p3 = pool.acquire('m', 0.3); // another threshold: a mic set to 0.3 (its profile's, or the slider moved)
const spared = p3.threshold === 0.3 && pool.idle.length === 2 && pool.dropped === 0 && pool.acquire('m', 0.5) === p2; // the 0.5 spares wait for a mic set to 0.5
pool.release(p2, 'm', 0.5);
pool.keep('m', [0.3]); // no mic is set to 0.5 any more (Session.retune says so): they would never be handed out again
const switched = pool.idle.length === 0 && pool.dropped === 2 && collections === 1;
const six = Array.from({ length: 6 }, () => pool.acquire('m', 0.3));
six.forEach((p) => pool.release(p, 'm', 0.3));
const capped = pool.idle.length === 4 && pool.dropped === 4 && pool.idle.every((d, i) => d.vad === six[i + 2]);
t.check('UNIT-VAD-01', 'detector pool: a detector given back is reset and handed out again, only to a mic with its threshold; spares of another threshold stay until no mic is set to it (keep()), and spares beyond 4 go; what goes is collected',
  reused && spared && switched && capped, `reused ${reused}, another threshold's spares kept ${spared}, dropped once no mic wants them ${switched}, at most 4 spares ${capped}; ${pool.created} made, ${pool.dropped} dropped, ${collections} collections`);

/** Counts the Silero detectors sherpa-onnx makes while it is in place, and how many of them are still in memory. */
const sherpa = createRequire(import.meta.url)('sherpa-onnx-node');
function vadCounter() {
  const Real = sherpa.Vad;
  let freed = 0;
  const registry = new FinalizationRegistry(() => freed++);
  const counter = { made: 0, registry, alive: () => counter.made - freed, restore: () => (sherpa.Vad = Real) };
  sherpa.Vad = class extends Real {
    constructor(config, seconds) {
      super(config, seconds);
      counter.made++;
      registry.register(this, undefined); // nothing to hold; the callback only counts
    }
  };
  return counter;
}
const stub = { supportsPrompt: false, avgMs: 10, tryTranscribe: () => null, transcribe: async () => ({ text: 'o propoziție', model: 'stub', ms: 1 }) };
/** Two mics' audio from `from` to `to` seconds, in the page's 1600-sample chunks; mics: 1 sends mic 1 only. */
function stream(session, [m1, m2], from, to, mics = 2) {
  for (let i = Math.round(from * SR); i + 1600 <= Math.round(to * SR); i += 1600) {
    const frame = new Float32Array(mics * 1600);
    frame.set(m1.subarray(i, i + 1600));
    if (mics === 2) frame.set(m2.subarray(i, i + 1600), 1600);
    session.audio(frame, mics);
  }
}
const turns = () => new Promise((resolve) => setTimeout(resolve, 20)); // a few turns of the event loop: collections run

const VAD_IDS = ['UNIT-VAD-02', 'UNIT-VAD-03', 'UNIT-VAD-04', 'UNIT-VAD-05'];
if (!silero) {
  for (const id of VAD_IDS) t.skip(id, 'Silero detectors reused', `no ${config.vad.sileroModel} (npm run setup)`);
} else {
  const talk = twoMics(concat(silence(0.3), A), concat(silence(0.6), B), { bleedDb: 12 });
  const model = config.vad.sileroModel;

  // A detector given back mid-sentence and handed out again decides exactly as a new one.
  const own = new VadPool({ collect: () => {} });
  const decide = (d, x) => Array.from({ length: Math.floor(x.length / 512) }, (_, i) => (d.isSpeech(x.subarray(i * 512, (i + 1) * 512)) ? 1 : 0)).join('');
  const fresh = new SileroDetector({ model, threshold: 0.5, pool: own });
  const first = decide(fresh, lead(A));
  decide(fresh, B.subarray(0, 2 * SR)); // stops in the middle of B's sentence
  const midSentence = (fresh.vad as Vad).isDetected(); // not released yet
  const handle = fresh.vad;
  fresh.release();
  const again = new SileroDetector({ model, threshold: 0.5, pool: own });
  const second = decide(again, lead(A));
  const other = new SileroDetector({ model, threshold: 0.3, pool: own });
  const spoken = first.split('').filter((c) => c === '1').length;
  t.check('UNIT-VAD-02', 'a Silero detector given back mid-sentence comes back as good as new: the same detector, the same decision on every frame',
    midSentence && again.vad === handle && second === first && spoken > 50 && other.vad !== handle && own.created === 2,
    `${midSentence ? 'given back mid-sentence' : 'given back in silence'}, ${again.vad === handle ? 'the same detector came back' : 'another detector came back'}; ${spoken} of ${first.length} frames speech, ${[...first].filter((c, i) => c !== second[i]).length} decided differently; another threshold got ${other.vad === handle ? 'the same one' : 'its own'}`);

  // 20 connections, each closed mid-sentence, then the mics changed 1 ↔ 2 twenty times in one session.
  const conf = { ...structuredClone(config), transcriptsDir: scratch('pool') };
  let count = vadCounter();
  const heard = new Set(); // what each connection's detectors decided, as the page sees it
  for (let k = 0; k < 20; k++) {
    const sent: any[] = [];
    const session = new Session({ send: (m) => sent.push(m), transcriber: stub, config: conf });
    stream(session, talk, 0, 1);
    session.close();
    heard.add(JSON.stringify(sent.filter((m) => m.type === 'vad')));
  }
  const byConnections = count.made;
  const session = new Session({ send: () => {}, transcriber: stub, config: conf });
  for (let k = 0; k < 21; k++) stream(session, talk, 0.2 * k, 0.2 * (k + 1), k % 2 ? 1 : 2);
  session.close();
  count.restore();
  t.check('UNIT-VAD-03', 'connections and mic changes reuse the Silero detectors: 20 connections with two mics and 20 mic changes make at most 2',
    count.made <= 2 && heard.size === 1, `${byConnections} made by 20 connections, ${count.made - byConnections} by 20 mic changes (without the fix 60 and 33); ${heard.size === 1 ? 'every connection heard the same' : `${heard.size} different results`}`);

  // 20 threshold changes (random slider values) while two mics talk, a message at a time as from the page.
  count = vadCounter();
  const tuned = new Session({ send: () => {}, transcriber: stub, config: conf });
  stream(tuned, talk, 0, 0.4);
  await turns();
  const rss0 = process.memoryUsage().rss;
  let seed = 11;
  const values = Array.from({ length: 20 }, () => Number((0.1 + 0.05 * ((seed = (seed * 16807) % 2147483647) % 17)).toFixed(2)));
  for (const [k, vadThreshold] of values.entries()) {
    applyTuning(conf, { vadThreshold });
    tuned.retune();
    stream(tuned, talk, 0.4 + 0.1 * k, 0.5 + 0.1 * k);
    await new Promise((resolve) => setImmediate(resolve));
  }
  await turns();
  const last = values.at(-1);
  const applied = tuned.mics.every(({ segmenter: { detector } }) => (detector as SileroDetector).threshold === last && ((detector as SileroDetector).vad as Vad).config.sileroVad.threshold === last);
  const alive = count.alive();
  const grown = Math.round((process.memoryUsage().rss - rss0) / 1048576);
  tuned.close();
  count.restore();
  t.check('UNIT-VAD-04', 'threshold changes free the detectors they replace: after 20 changes with two mics at most 4 are in memory, the last threshold applied',
    alive <= 4 && applied, `${count.made} made, ${alive} still in memory (without the fix all of them); last threshold ${last} ${applied ? 'applied on both mics' : 'not applied'}; process memory ${grown >= 0 ? '+' : ''}${grown} MB`);

  // A closed session gives its detectors back and takes no more audio (the page keeps sending while Ctrl+C waits for
  // the last sentence); before, saving that audio reopened the WAVs and wiped the recording.
  const out = scratch('closed');
  const closing = new Session({ send: () => {}, transcriber: stub, config: { ...conf, transcriptsDir: out } });
  closing.setOptions({ saveAudio: true });
  stream(closing, talk, 0, 2);
  closing.close();
  const given = closing.mics.every(({ segmenter }) => (segmenter.detector as SileroDetector).vad === null);
  const wavs = () => fs.readdirSync(out).filter((f) => f.endsWith('.wav')).sort().map((f) => (fs.statSync(path.join(out, f)).size - 44) / (2 * SR));
  const before = wavs();
  let thrown: any = null;
  try {
    stream(closing, talk, 2, 3);
  } catch (err) {
    thrown = err;
  }
  const after = wavs();
  await turns(); // the last sentence is still being saved
  fs.rmSync(out, { recursive: true, force: true });
  fs.rmSync(conf.transcriptsDir, { recursive: true, force: true });
  t.check('UNIT-VAD-05', 'a closed session gives its detectors back and ignores audio sent after: the WAVs keep the recording',
    given && !thrown && before.length === 2 && before.every((s) => s === 2) && after.join() === before.join(),
    `detectors ${given ? 'given back' : 'kept'}; ${thrown ? `audio after close threw ${thrown.message}; ` : ''}WAVs ${before.map((s) => `${s} s`).join(', ')} at close, ${after.map((s) => `${s} s`).join(', ')} after 1 s more audio`);

  // UNIT-MICSET-02: each mic its own threshold (per-mic profiles): mic 1 at 0.35, mic 2 at 0.6.
  {
    const confM = { ...structuredClone(config), transcriptsDir: scratch('micset') };
    let thresholds = [0.35, 0.6];
    const vadFor = (mic: number) => ({ ...confM.vad, sileroThreshold: thresholds[mic] ?? confM.vad.sileroThreshold });
    const set = (sess: Session) => sess.mics.map(({ segmenter: { detector } }) => `${(detector as SileroDetector).threshold}/${((detector as SileroDetector).vad as Vad).config.sileroVad.threshold}`).join(' ');
    vadPool.keep(confM.vad.sileroModel, thresholds); // start without the spares other tests left
    const counter = vadCounter();
    const sess = new Session({ send: () => {}, transcriber: stub, config: confM, vadFor });
    stream(sess, talk, 0, 0.4);
    const own = set(sess);
    const made = counter.made;
    for (let k = 0; k < 20; k++) stream(sess, talk, 0.4 + 0.1 * k, 0.5 + 0.1 * k, k % 2 ? 2 : 1); // 20 changes, ending on two mics
    const byChanges = counter.made - made;
    const mic2 = (sess.mics[1].segmenter.detector as SileroDetector).vad;
    thresholds = [0.4, 0.6]; // mic 1's profile changed
    sess.retune();
    const retuned = set(sess);
    const sameMic2 = (sess.mics[1].segmenter.detector as SileroDetector).vad === mic2;
    const oldGone = !vadPool.idle.some((d) => d.threshold === 0.35);
    stream(sess, talk, 2.4, 2.5, 1); // one mic: both detectors given back, mic 1's taken again
    sess.retune();
    const mic2Spare = vadPool.idle.some((d) => d.threshold === 0.6);
    sess.close();
    counter.restore();
    fs.rmSync(confM.transcriptsDir, { recursive: true, force: true });
    t.check('UNIT-MICSET-02', 'each mic its own threshold: each detector has its mic\'s (0.35 and 0.6, in sherpa-onnx too); 20 mic changes with the two thresholds make no new detector; mic 1\'s profile changed: mic 1 gets 0.4, mic 2 keeps its detector, the 0.35 spare goes and the spare at mic 2\'s 0.6 stays',
      own === '0.35/0.35 0.6/0.6' && byChanges === 0 && retuned === '0.4/0.4 0.6/0.6' && sameMic2 && oldGone && mic2Spare,
      `thresholds ${own}, then ${retuned}; ${byChanges} detectors made by 20 mic changes (10 before: each change back to two mics dropped the spare of the other threshold); mic 2 ${sameMic2 ? 'kept' : 'changed'} its detector; 0.35 spare ${oldGone ? 'gone' : 'still kept'}; 0.6 spare ${mic2Spare ? 'kept' : 'gone'}`);
  }
}

// ---------- the benchmark suite (scripts/benchmark-suite.ts): its scores, audio, plan and a whole run on a stand-in ----------
{
  // UNIT-BENCH-01: steadiness of a live line, the way Canary revises it (as UNIT-STEADY-01's guesses).
  const shown = ['Azi vorbim', 'Astăzi vorbim despre', 'Astăzi vorbim despre model', 'Astăzi vorbim despre modelele noi'];
  const s = liveSteadiness(shown, 'Astăzi vorbim despre modelele noi de azi.');
  const sum = sumSteadiness([s]);
  t.check('UNIT-BENCH-01', 'live-text steadiness: "Azi" and "model" taken back = 3 words erased in 2 of 5 updates; 5 of the final\'s 7 words were on screen',
    s.erased === 3 && s.rewrites === 2 && s.updates === 5 && s.covered === 5 && s.finalWords === 7 && Math.abs(sum.normalizedErasure - 3 / 7) < 1e-9 && sum.rewriteShare === 0.4 && Math.abs(sum.coverage - 5 / 7) < 1e-9,
    JSON.stringify(s));
  const steady = liveSteadiness(['Astăzi', 'Astăzi vorbim despre', 'Astăzi vorbim despre modelele noi'], 'Astăzi vorbim despre modelele noi.');
  t.check('UNIT-BENCH-01', 'a line that only grows erases nothing, and a final equal to it is fully covered', steady.erased === 0 && steady.rewrites === 0 && steady.covered === steady.finalWords, JSON.stringify(steady));
  t.check('UNIT-BENCH-01', 'no live text at all: nothing erased, nothing covered', JSON.stringify(liveSteadiness([], 'ana are mere')) === JSON.stringify({ erased: 0, rewrites: 0, updates: 1, covered: 0, finalWords: 3 }));

  // UNIT-BENCH-02: the fixed clip selection.
  const all = Array.from({ length: 883 }, (_, i) => ({ file: `${String(i).padStart(4, '0')}.wav`, ref: 'x', seconds: 10 }));
  const hundred = selectClips(all, 100);
  const again = selectClips([...all].reverse().sort((a, b) => (a.file < b.file ? -1 : 1)), 100);
  const gaps = hundred.slice(1).map((c, i) => Number(c.file.slice(0, 4)) - Number(hundred[i].file.slice(0, 4)));
  t.check('UNIT-BENCH-02', '100 of 883 clips: the same clips every time, spread evenly (8 or 9 apart), the first one first; asking for more than there are gives all',
    hundred.length === 100 && hundred[0] === all[0] && gaps.every((g) => g === 8 || g === 9) && JSON.stringify(hundred) === JSON.stringify(again) && selectClips(all, 2000).length === 883 && selectClips(all, 0).length === 0,
    `gaps ${Math.min(...gaps)}–${Math.max(...gaps)}`);

  // UNIT-BENCH-03: the plan fits the model's share of the time.
  const roomy = planStages(all, 0.02, 3600); // 50× real-time, an hour
  const tight = planStages(all, 0.5, 120); // 2× real-time, two minutes
  const sized = planStages(all, 0.02, 3600, { accuracy: 30, live: 5 });
  t.check('UNIT-BENCH-03', 'a fast model in an hour keeps the full stages; a slow one in two minutes shrinks every stage, never below its minimum; asked-for sizes are kept when they fit',
    roomy.fits && roomy.sizes.accuracy === STAGES.accuracy.full && roomy.sizes.live === STAGES.live.full
      && !tight.fits && tight.sizes.accuracy < STAGES.accuracy.full && tight.sizes.accuracy >= STAGES.accuracy.min && tight.sizes.live >= STAGES.live.min && tight.sizes.robustness >= STAGES.robustness.min && tight.sizes.silence === STAGES.silence.full
      && sized.sizes.accuracy === 30 && sized.sizes.live === 5,
    `roomy ${JSON.stringify(roomy.sizes)} ${roomy.estimatedSec.toFixed(0)} s; tight ${JSON.stringify(tight.sizes)} ${tight.estimatedSec.toFixed(0)} s`);

  // UNIT-BENCH-04: the synthetic conditions.
  const tone = Float32Array.from({ length: 3 * SR }, (_, i) => 0.3 * Math.sin((2 * Math.PI * 220 * i) / SR));
  const noisy = withNoise(tone, 20);
  const added = Float32Array.from(noisy, (v, i) => v - tone[i]);
  const snr = db(rms(tone) / rms(added));
  const quiet = withGain(tone, -20);
  const roomy2 = inRoom(tone);
  const same = withNoise(tone, 20);
  t.check('UNIT-BENCH-04', 'noise at 20 dB SNR measures 20 dB (±0.5); −20 dB gain is a tenth of the level; the room keeps the level; the same seed gives the same audio; silence is zeros',
    Math.abs(snr - 20) < 0.5 && Math.abs(rms(quiet) / rms(tone) - 0.1) < 0.005 && Math.abs(rms(roomy2) / rms(tone) - 1) < 0.05 && roomy2.length > tone.length
      && noisy.every((v, i) => v === same[i]) && benchSilence(2).length === 2 * SR && benchSilence(2).every((v) => v === 0) && joinClips([tone, tone], 0.5).length === 2 * tone.length + SR / 2,
    `SNR ${snr.toFixed(2)} dB, quiet ×${(rms(quiet) / rms(tone)).toFixed(3)}, room ×${(rms(roomy2) / rms(tone)).toFixed(3)}`);

  // UNIT-BENCH-05: the computer's description, nothing personal.
  const info = await machineInfo();
  const text = JSON.stringify(info);
  t.check('UNIT-BENCH-05', 'machine info has the OS, CPU, memory, GPU list, compute devices, Node and app version, and no user or host name',
    info.os.platform === process.platform && info.cpu.cores > 0 && (info.ramGb as number) > 0 && Array.isArray(info.gpus) && Array.isArray(info.compute) && info.node === process.version && typeof info.app.version === 'string'
      && !text.includes(os.hostname()) && !text.includes(os.userInfo().username) && describeMachine(info).includes(`${info.ramGb} GB`),
    describeMachine(info));

  // UNIT-BENCH-06..08: a whole run on a stand-in model over a three-clip set cut from the fixture.
  const set = scratch('bench');
  fs.mkdirSync(path.join(set, 'test'));
  const fixture = loadWav(FIXTURE);
  const cuts: [from: number, to: number, ref: string][] = [[0, 6.8, 'Bună ziua dragi colegi, astăzi vorbim despre munții noștri.'], [7.3, 11.2, 'Vremea este frumoasă la munte.'], [11.2, 15.9, 'Cabana avea ferestre mari spre vale.']];
  const rows = cuts.map(([from, to, ref], i) => {
    const samples = fixture.subarray(Math.round(from * SR), Math.round(to * SR));
    const file = `clip-${i}.wav`;
    saveWav(path.join(set, 'test', file), samples);
    return { file, ref, samples };
  });
  fs.writeFileSync(path.join(set, 'test.tsv'), rows.map((r, i) => [i, r.file, r.ref, r.ref.toLowerCase(), '', r.samples.length, 'FEMALE'].join('\t')).join('\n'));
  const clips = loadClips(set);
  let current: { samples: Float32Array, ref: string } | null = null;
  const load = (c) => {
    current = { samples: clipSamples(c, set), ref: c.ref };
    return current.samples;
  };
  // The stand-in: the reference for a whole clip (under any condition); for the audio so far, that many words, the
  // unfinished last one guessed wrong (so the raw live line rewrites it each time, as a real model does); nothing for
  // silence or noise.
  let loadFails = false;
  let guessNo = 0;
  const isPrefix = (samples) => current && samples.length < current.samples.length && samples.subarray(0, 200).every((v, i) => v === (current as { samples: Float32Array }).samples[i]);
  class Bench extends Transcriber {
    createEngine() {
      return {
        device: 'CPU',
        load: async () => { if (loadFails) throw new Error('stand-in cannot load'); },
        unload: async () => {},
        kill: () => {},
        transcribe: async (samples) => {
          await sleep(2); // so the speeds are numbers
          const whole = rows.find((r) => r.samples.length === samples.length || r.samples.length + 1072 === samples.length); // the room adds 67 ms
          if (whole) return { text: whole.ref };
          if (isPrefix(samples)) {
            const cur = current as { samples: Float32Array, ref: string }; // isPrefix() checked it
            const words = cur.ref.split(' ');
            const out = words.slice(0, Math.round((words.length * samples.length) / cur.samples.length));
            if (out.length) out[out.length - 1] = `xx${guessNo++}`; // never the same wrong guess twice
            return { text: out.join(' ') };
          }
          const joined = rows.map((r) => r.ref).join(' ');
          return { text: samples.length > 12 * SR && rms(samples) > 0.001 ? joined : '' }; // joined clips (16 s), or silence
        },
      };
    }
  }
  const keepKey = config.elevenlabs.apiKey;
  config.elevenlabs.apiKey = 'stand-in'; // makes the cloud model count as installed; the engine is the stand-in above
  const model = findModel('elevenlabs-scribe-v2') as Model; // in the catalogue
  const logError = console.error;
  console.error = () => {};
  let full;
  let late;
  let broken;
  try {
    full = await runModel({ model, transcriber: new Bench(structuredClone(config)), clips, load, budgetSec: 600, deadline: Date.now() + 60000 });
    late = await runModel({ model, transcriber: new Bench(structuredClone(config)), clips, load, budgetSec: 600, deadline: Date.now() - 1 });
    loadFails = true;
    broken = await runModel({ model, transcriber: new Bench(structuredClone(config)), clips, load });
  } finally {
    config.elevenlabs.apiKey = keepKey;
    console.error = logError;
    fs.rmSync(set, { recursive: true, force: true });
  }
  const st = full.stages;
  t.check('UNIT-BENCH-06', 'a whole run on a stand-in: every stage has its numbers; a model that writes the reference scores 0 % WER, on every condition and on the joined long sentences; silence gets no words',
    !full.error && !full.truncated && full.load.device === 'CPU' && st.accuracy.done === 3 && st.accuracy.werStrict === 0 && st.accuracy.speed > 0 && Object.keys(st.accuracy.perClip).length === 3
      && Object.keys(st.robustness.conditions).length === CONDITIONS.length + 1 && Object.values(st.robustness.conditions).every((c: any) => c.werPlain === 0)
      && st.length.lengths.length >= 1 && st.length.lengths.every((l) => l.werPlain === 0 && l.msPerSentence >= 0) && st.silence.inputs.length === SILENCE_INPUTS.length && st.silence.hallucinated === 0,
    `${full.error ?? ''} accuracy ${JSON.stringify({ done: st.accuracy?.done, wer: st.accuracy?.werStrict })}, robustness ${Object.keys(st.robustness?.conditions ?? {}).join('/')}, lengths ${st.length?.lengths.map((l) => l.target).join('/')}, silence ${st.silence?.hallucinated}`);
  const lv = st.live;
  t.check('UNIT-BENCH-06', 'live text on the app\'s schedule: several guesses per sentence from 0.6 s on; the raw line rewrites its wrongly guessed last word (erasure > 0), Steady live text never does (0) and still shows most of the sentence before the final',
    lv.done === 3 && lv.guessesPerSentence >= 3 && lv.sentences.every((x) => x.guesses[0].at === 0.6 && x.guesses.every((g, i) => i === 0 || g.at >= x.guesses[i - 1].at + 0.5))
      && lv.raw.normalizedErasure > 0 && lv.steady.normalizedErasure === 0 && lv.steady.coverage > 0.5 && lv.raw.coverage > 0.5 && lv.firstLiveSec.raw >= 0.6 && lv.finalMs >= 0,
    `${lv.guessesPerSentence?.toFixed(1)} guesses; erasure raw ${lv.raw?.normalizedErasure.toFixed(2)} steady ${lv.steady?.normalizedErasure.toFixed(2)}; coverage raw ${lv.raw?.coverage.toFixed(2)} steady ${lv.steady?.coverage.toFixed(2)}; first live ${lv.firstLiveSec?.raw} s`);
  t.check('UNIT-BENCH-07', 'past the deadline: the model still loads and is warmed up, every stage stops at once and says so, nothing throws; a model that cannot load gives an error, not a crash',
    late.truncated && late.load && late.stages.accuracy.done === 0 && late.stages.accuracy.truncated && late.stages.live.truncated && late.stages.silence.truncated && !late.error
      && broken.error && /cannot load/.test(broken.error) && !broken.stages.accuracy,
    `late: ${late.stages.accuracy?.done} clips, truncated ${late.truncated}; broken: ${broken.error}`);
  const run = { name: 'unit', startedAt: new Date().toISOString(), minutes: 10, parallel: 2, machine: info, dataset: { clips: 3 }, models: [full, broken], seconds: 1 };
  const report = renderReport(run);
  const args = parseArgs(['--minutes', '500', '--models', 'a, b', '--clips', '10', '--label', 'My Laptop/1', '--parallel', '0']);
  t.check('UNIT-BENCH-08', 'the report lists the model in every section, the machine, the parallel warning and the model that could not run; the command line caps the budget at 120 min and 1 model at a time',
    ['## Accuracy and speed', '## Live text', '## Noise, a quiet speaker', '## Silence and noise alone', '## Models that could not run', model.label, describeMachine(info), 'side by side', 'cannot load'].every((x) => report.includes(x))
      && args.minutes === 120 && args.parallel === 1 && JSON.stringify(args.models) === '["a","b"]' && args.sizes.accuracy === 10 && args.sizes.live === STAGES.live.full && args.label === 'My-Laptop-1' && parseArgs([]).minutes === 60,
    `${report.length} chars; ${JSON.stringify({ minutes: args.minutes, parallel: args.parallel, label: args.label })}`);
}

// ---------- streaming live text (#109, scripts/live-stream-bench.ts): a sentence streamed, on the simulated clock ----------
{
  // UNIT-BENCH-09: a stand-in stream writes a word per 0.8 s of audio from 1.0 s on, its first 3 letters for 0.4 s; feeds
  // take ~0 ms, so a text is on screen when its audio is there. The final model writes the sentence with one word
  // changed, the way Canary corrects the streaming model.
  const words = ['Astăzi', 'vorbim', 'despre', 'modelele', 'noi', 'azi'];
  const seconds = 5.2;
  const samples = new Float32Array(Math.round(seconds * SR));
  let fedSec = 0;
  let closes = 0;
  const textAt = (sec: number) => {
    const n = Math.max(0, Math.floor((sec - 1.0) / 0.4 + 1e-9) + 1);
    const done = Math.floor(n / 2);
    return [...words.slice(0, done), ...(n % 2 && done < words.length ? [words[done].slice(0, 3)] : [])].join(' ');
  };
  const open = async () => ({
    feed: async (chunk: Float32Array) => ((fedSec += chunk.length / SR), textAt(fedSec)),
    finish: async () => words.join(' '),
    close: () => void closes++,
  });
  const finalModel = { transcribe: async () => ({ text: 'Astăzi vorbim despre modelele noastre azi.', ms: 5, model: 'stand-in' }) } as unknown as Transcriber;
  const r = await liveSentenceStreamed(open, finalModel, samples);
  const steadyShown: string[] = [];
  const steadyText = new SteadyText();
  for (const u of r.updates) {
    const text = steadyText.update(u.text);
    if (text) steadyShown.push(text);
  }
  const partial = steadyShown.some((text) => text.split(' ').some((w) => !words.includes(w)));
  t.check('UNIT-BENCH-09', 'a streamed sentence (#109): fed 100 ms at a time, the text on screen when its audio is there; the raw line shows half-written words and so erases some, Steady live text keeps each word back until it is whole and erases only what the final changed; the final replaces one word on screen; the stream\'s own text, closed once, no wait for the final',
    r.feeds === 52 && r.updates.length === 10 && Math.abs((r.firstLive.raw as number) - 1.0) < 0.06 && (r.firstAudio.raw as number) <= (r.firstLive.raw as number)
      && (r.firstLive.steady as number) > (r.firstLive.raw as number) && !partial && r.raw.erased > r.steady.erased && r.steady.erased === 1
      && r.replaced.steady === 1 && r.streamText === 'Astăzi vorbim despre modelele noi azi' && r.final.wait === 0 && r.final.text === 'Astăzi vorbim despre modelele noastre azi.' && closes === 1,
    `${r.feeds} feeds, ${r.updates.length} updates (${r.updates.map((u) => `${u.at} s "${u.text}"`).join(', ')}); first words raw ${r.firstLive.raw} s, steady ${r.firstLive.steady} s, audio alone ${r.firstAudio.raw} s; erased raw ${r.raw.erased}, steady ${r.steady.erased}; replaced ${JSON.stringify(r.replaced)}; steady lines ${steadyShown.join(' | ')}`);
  t.check('UNIT-BENCH-09', 'the words on screen the final did not keep: one changed word, none when the final only adds, all when there is no common word; nothing on screen replaces nothing',
    replacedWords('Ana are pere', 'Ana are mere.') === 1 && replacedWords('Ana are', 'Ana are mere roșii.') === 0 && replacedWords('unu doi', 'trei patru') === 2 && replacedWords('', 'Ana are mere.') === 0 && replacedWords(undefined, 'x') === 0,
    `${replacedWords('Ana are pere', 'Ana are mere.')}, ${replacedWords('Ana are', 'Ana are mere roșii.')}, ${replacedWords('unu doi', 'trei patru')}, ${replacedWords('', 'Ana are mere.')}`);
  // When each word was first on screen against when it was said (#109's delay per word); a live text after the final is never seen.
  const delays = wordDelays([{ shownAt: 0.8, text: 'Ana' }, { shownAt: 1.5, text: 'Ana are pere' }], 'Ana are mere.', 2.2, [{ text: 'Ana', end: 0.5 }, { text: 'are', end: 0.9 }, { text: 'mere', end: 1.6 }, { text: 'azi', end: 1.9 }]);
  const late = beforeFinal([{ shownAt: 1, text: 'a' }, { shownAt: 2, text: 'a b' }, { shownAt: 3, text: 'a b c' }], 2);
  t.check('UNIT-BENCH-09', 'delay per word: from a word\'s end to its first moment on screen where the final has it, a word only the final brings from the final\'s arrival, a word the final lacks not counted; the common words of two lists in order; a live text after the final is dropped',
    JSON.stringify(delays.map((d) => Number(d.toFixed(2)))) === '[0.3,0.6,0.6]' && JSON.stringify(lcsPairs(['a', 'b', 'c', 'd'], ['a', 'c', 'x', 'd'])) === '[[0,0],[2,1],[3,3]]' && late.length === 2,
    `delays ${delays.map((d) => d.toFixed(2)).join(', ')}; pairs ${JSON.stringify(lcsPairs(['a', 'b', 'c', 'd'], ['a', 'c', 'x', 'd']))}; ${late.length} texts before the final`);
  const frames = Object.entries(LATENCIES).filter(([sec, g]) => Math.abs((g.chunkMs + g.rightMs) / 1000 - Number(sec)) < 1e-9 && [g.leftMs, g.chunkMs, g.rightMs].every((ms) => ms % 80 === 0));
  t.check('UNIT-BENCH-09', 'each look-ahead setting of the measurement is chunk + right, in whole 80 ms encoder frames, with NVIDIA\'s 5.6 s of context',
    frames.length === Object.keys(LATENCIES).length && Object.values(LATENCIES).every((g) => g.leftMs === 5600) && ['0.32', '0.56', '1.12'].every((k) => k in LATENCIES),
    Object.entries(LATENCIES).map(([k, g]) => `${k}: ${g.leftMs}/${g.chunkMs}/${g.rightMs}`).join(', '));
}

// ---------- the noise-removal measurement (#75, scripts/denoise-bench.ts): its audio, DeepFilterNet's build, a whole run on stand-ins ----------
{
  // UNIT-DENOISE-01: another person talking under the speech, and the pitch that tells two people apart.
  const sine = (hz: number, seconds: number, level = 0.3) => Float32Array.from({ length: Math.round(seconds * SR) }, (_, i) => level * Math.sin((2 * Math.PI * hz * i) / SR) + (level / 2) * Math.sin((4 * Math.PI * hz * i) / SR));
  const speech = sine(220, 3);
  const voice = sine(140, 1, 0.5);
  const mixed = withVoice(speech, [voice], 10);
  const under = Float32Array.from(mixed, (v, i) => v - speech[i]);
  const voiceSnr = db(rms(speech) / rms(under));
  const pause = under.subarray(Math.round(1.05 * SR), Math.round(1.25 * SR)); // the voice is 1 s, then the 0.3 s pause of joinClips
  const again = withVoice(speech, [voice], 10);
  const pitches = [110, 150, 220].map((hz) => medianPitch(sine(hz, 1)));
  const fixturePitch = medianPitch(loadWav(FIXTURE));
  t.check('UNIT-DENOISE-01', 'another person 10 dB under the speech measures 10 dB (±0.5), repeated with a pause to last the whole clip; the same audio every time; no voice adds nothing; the pitch of 110, 150 and 220 Hz voices is found (±3 %), silence has none',
    Math.abs(voiceSnr - 10) < 0.5 && mixed.length === speech.length && pause.every((v) => Math.abs(v) < 1e-6) && rms(under.subarray(2 * SR)) > 0
      && mixed.every((v, i) => v === again[i]) && withVoice(speech, [], 10).every((v, i) => Math.abs(v - speech[i]) < 1e-6)
      && pitches.every((p, i) => p !== null && Math.abs(p / [110, 150, 220][i] - 1) < 0.03) && medianPitch(benchSilence(1)) === null && fixturePitch !== null && fixturePitch > 60 && fixturePitch < 400,
    `SNR ${voiceSnr.toFixed(2)} dB; pitches ${pitches.map((p) => p?.toFixed(1)).join(' / ')} Hz; the fixture's voice ${fixturePitch?.toFixed(0)} Hz`);

  // Who talks under each clip: other sentences, by a voice pitched 20 % apart, as long as the clip.
  const clip = (file: string, id: string, seconds = 4) => ({ file, ref: `sentence ${id}`, seconds, id });
  const targets = [clip('t1.wav', '1', 7), clip('t2.wav', '2')];
  const pool = [clip('a.wav', '1'), clip('b.wav', '3'), clip('c.wav', '4'), clip('d.wav', '5'), clip('e.wav', '6')];
  const hz: Record<string, number> = { 't1.wav': 100, 't2.wav': 140, 'a.wav': 140, 'b.wav': 105, 'c.wav': 130, 'd.wav': 125, 'e.wav': 101 };
  const picked = pickVoices(targets, pool, (c) => hz[c.file]);
  const fallback = pickVoices([clip('t3.wav', '7', 2)], pool, () => null);
  const files = (list) => list.map((c) => c.file).join();
  t.check('UNIT-DENOISE-01', 'the other voice: never the same sentence (a.wav reads t1\'s), only voices pitched at least 20 % apart (not b, e at 100 Hz), as many as it takes to last the clip, each target from its own place in the pool; without pitches, any other sentence',
    files(picked[0]) === 'c.wav,d.wav' && files(picked[1]) === 'e.wav' && files(fallback[0]) === 'a.wav',
    `t1 (100 Hz, 7 s) ← ${files(picked[0])}; t2 (140 Hz) ← ${files(picked[1])}; no pitch ← ${files(fallback[0])}`);

  // UNIT-DENOISE-02..04: the inputs, the cleaning and the scoring of a whole measurement over six clips cut from the fixture.
  const set = scratch('denoise-set');
  const dir = scratch('denoise-run');
  fs.mkdirSync(path.join(set, 'test'));
  const fixture = loadWav(FIXTURE);
  const cuts: [number, number, string][] = [[0, 3.4, 'Bună ziua dragi colegi'], [3.4, 6.8, 'astăzi vorbim despre munții noștri'], [7.3, 9.2, 'Vremea este frumoasă'], [9.2, 11.2, 'la munte'],
    [11.2, 13.5, 'Cabana avea ferestre'], [13.5, 15.9, 'mari spre vale']];
  const rows = cuts.map(([from, to, ref], i) => ({ file: `clip-${i}.wav`, ref, samples: fixture.subarray(Math.round(from * SR), Math.round(to * SR)) }));
  for (const r of rows) saveWav(path.join(set, 'test', r.file), r.samples);
  fs.writeFileSync(path.join(set, 'test.tsv'), rows.map((r, i) => [100 + i, r.file, r.ref, r.ref.toLowerCase(), '', r.samples.length, 'MALE'].join('\t')).join('\n'));
  const clips = loadClips(set);
  const load = (c) => clipSamples(c, set);
  const pitchOf = (c) => 100 + 30 * Number(c.file.match(/\d/)?.[0]); // 100, 130, 160… Hz: every clip another person
  const lines: string[] = [];
  let inputs;
  let rerun;
  try {
    inputs = exportInputs({ clips, load, dir, sizes: { accuracy: 4, robustness: 2 }, pitch: pitchOf, log: (l) => lines.push(l) });
    const before = fs.readdirSync(audioDir(dir, 'input', 'noise10')).map((f) => fs.statSync(path.join(audioDir(dir, 'input', 'noise10'), f)).mtimeMs);
    rerun = exportInputs({ clips, load, dir, sizes: { accuracy: 4, robustness: 2 }, pitch: pitchOf, log: (l) => lines.push(l) });
    const after = fs.readdirSync(audioDir(dir, 'input', 'noise10')).map((f) => fs.statSync(path.join(audioDir(dir, 'input', 'noise10'), f)).mtimeMs);
    const ids = inputs.conditions.map((c) => c.id);
    const chosen = inputs.conditions[0].clips.map((c) => c.file);
    const decoded = (cond, file) => decodeWav(fs.readFileSync(path.join(audioDir(dir, 'input', cond), file)));
    const robustFiles = inputs.conditions[1].clips.map((c) => c.file);
    const noisy = decoded('noise10', robustFiles[0]);
    const room = decoded('room', robustFiles[0]);
    const clean = decoded('clean', robustFiles[0]);
    const voices = inputs.conditions.find((c) => c.id === 'voice10').clips.map((c) => c.voices);
    t.check('UNIT-DENOISE-02', 'the inputs: the clean clips and the suite\'s conditions plus another person on the robustness clips, as 16 kHz WAVs with their references in inputs.json; the voices are clips outside the robustness selection; a second export rewrites nothing',
      ids.join() === 'clean,noise20,noise10,quiet,room,voice10' && inputs.conditions[0].clips.length === 4 && inputs.conditions.slice(1).every((c) => c.clips.length === 2 && c.clips.every((x) => chosen.includes(x.file)))
        && JSON.stringify(JSON.parse(fs.readFileSync(path.join(dir, 'inputs.json'), 'utf8'))) === JSON.stringify(inputs)
        && noisy.sampleRate === SR && noisy.samples.length === clean.samples.length && room.samples.length === clean.samples.length + 1072 && Math.abs(db(rms(clean.samples) / rms(Float32Array.from(noisy.samples, (v, i) => v - clean.samples[i]))) - 10) < 0.6
        && voices.every((v) => v.length > 0 && v.every((f) => !robustFiles.includes(f))) && /14 files written/.test(lines[0]) && /0 files written/.test(lines[1]) && before.join() === after.join(),
      `${inputs.conditions.map((c) => `${c.id} ${c.clips.length}`).join(', ')}; voices ${JSON.stringify(voices)}; ${lines.join(' / ')}`);
  } catch (err: any) {
    t.check('UNIT-DENOISE-02', 'the inputs are made', false, err.stack);
  }

  // UNIT-DENOISE-03: DeepFilterNet's own build: the release asset for each computer, its SHA-256 checked, its command line.
  const bins = scratch('denoise-bin');
  const fetched: string[] = [];
  const fake = Buffer.from('#!/bin/sh\necho deep-filter\n');
  DEEP_FILTER.builds['test-x64'] = { asset: 'deep-filter-test', sha256: crypto.createHash('sha256').update(fake).digest('hex') };
  let good;
  let refused;
  let reused;
  let mode = 0;
  try {
    good = await ensureDeepFilter(bins, { platform: 'test', arch: 'x64', fetchTo: async (url, file) => { fetched.push(url); fs.writeFileSync(file, fake); } });
    mode = fs.statSync(good).mode;
    reused = await ensureDeepFilter(bins, { platform: 'test', arch: 'x64', fetchTo: async (url) => { fetched.push(url); } });
    fs.rmSync(good);
    await ensureDeepFilter(bins, { platform: 'test', arch: 'x64', fetchTo: async (_url, file) => fs.writeFileSync(file, 'tampered') }).catch((err) => (refused = err.message));
  } finally {
    delete DEEP_FILTER.builds['test-x64'];
  }
  const log = 'INFO  deep_filter] Enhanced audio file /a/b c.wav in 0.91 (RTF: 0.25)\nWARN clipping\nINFO  deep_filter] Enhanced audio file d.wav in 0.5 (RTF: 0.05)';
  const timings = parseTimings(log);
  t.check('UNIT-DENOISE-03', 'deep-filter 0.5.6: a build for Apple silicon, Intel Macs, Windows and Linux from DeepFilterNet\'s release, none for others; downloaded once into the given folder and executable; a file that does not match its SHA-256 is deleted, not run; the delay compensated, the 12 dB variant limits the attenuation; its timings read from its log',
    deepFilterBuild('darwin', 'arm64')?.asset === 'deep-filter-0.5.6-aarch64-apple-darwin' && deepFilterBuild('win32', 'x64')?.asset.endsWith('.exe') && deepFilterBuild('linux', 'x64') !== null && deepFilterBuild('darwin', 'x64') !== null && deepFilterBuild('sunos', 'x64') === null
      && Object.values(DEEP_FILTER.builds).every((b) => /^[0-9a-f]{64}$/.test(b.sha256)) && good === path.join(bins, 'deep-filter-0.5.6') && reused === good && fetched.length === 1 && fetched[0] === `${DEEP_FILTER.release}deep-filter-test`
      && (process.platform === 'win32' || (mode & 0o100) !== 0) && /does not match its SHA-256/.test(refused ?? '') && !fs.existsSync(good)
      && deepFilterArgs(VARIANTS[0], 'out', ['a.wav', 'b.wav']).join(' ') === '--compensate-delay -v -o out a.wav b.wav' && deepFilterArgs(VARIANTS[1], 'out', ['a.wav']).join(' ') === '--compensate-delay -v --atten-lim-db 12 -o out a.wav'
      && timings.length === 2 && timings[0].file === '/a/b c.wav' && Math.abs(timings[0].audioSec - 3.64) < 1e-9 && timings[1].seconds === 0.5,
    `downloaded ${fetched.length}× (${fetched[0]}); tampered: ${refused}; timings ${JSON.stringify(timings)}`);
  fs.rmSync(bins, { recursive: true, force: true });

  // UNIT-DENOISE-04: a whole measurement on stand-ins. The perfect cleaner gives back each clip's clean recording; the
  // useless one copies its input. The stand-in model writes the reference for a clean recording, and for anything else
  // the reference with every other word wrong.
  const runs: string[][] = [];
  const cleaner = (perfect: boolean) => async (_bin, args) => {
    runs.push(args);
    const out = args[args.indexOf('-o') + 1];
    const files = args.slice(args.indexOf('-o') + 2);
    for (const f of files) fs.copyFileSync(perfect ? path.join(audioDir(dir, 'input', 'clean'), path.basename(f)) : f, path.join(out, path.basename(f)));
    return files.map((f) => `Enhanced audio file ${f} in 0.10 (RTF: 0.01)`).join('\n');
  };
  const cleanSamples = (inputs?.conditions[0].clips ?? []).map((c) => ({ ref: c.ref, samples: decodeWav(fs.readFileSync(path.join(audioDir(dir, 'input', 'clean'), c.file))).samples }));
  const model = async (samples: Float32Array) => {
    const hit = cleanSamples.find((c) => c.samples.length === samples.length && c.samples.every((v, i) => v === samples[i]));
    if (hit) return { hyp: hit.ref, ms: 5 };
    const near = cleanSamples.reduce((a, b) => (Math.abs(b.samples.length - samples.length) < Math.abs(a.samples.length - samples.length) ? b : a));
    return { hyp: near.ref.split(' ').map((w, i) => (i % 2 ? 'xx' : w)).join(' '), ms: 5 };
  };
  let measured;
  let useless;
  let partial;
  let missingFile;
  let report = '';
  let resumed: string[][] = [];
  try {
    const perfect = [VARIANTS[0]];
    const stats = await cleanInputs({ dir, inputs, bin: 'deep-filter', variants: perfect, run: cleaner(true) });
    const first = runs.length;
    await cleanInputs({ dir, inputs, bin: 'deep-filter', variants: perfect, run: cleaner(true) });
    resumed = runs.slice(first);
    const saves: number[] = [];
    const tr = await transcribeAll({ dir, inputs, transcribe: model, variants: perfect, save: (x) => saves.push(Object.keys(x).length) });
    partial = judgeGate([{ id: 'm', label: 'Stand-in', scores: scoreTranscripts(inputs, { input: tr.input }) }], perfect);
    measured = { stats, tr, saves, scores: scoreTranscripts(inputs, tr) };
    const gate = judgeGate([{ id: 'm', label: 'Stand-in', scores: measured.scores }], perfect);
    report = renderDenoiseReport({ schema: 1, name: 'unit', startedAt: new Date().toISOString(), machine: await machineInfo(), deepFilter: { version: DEEP_FILTER.version, build: 'stand-in', variants: perfect }, inputs, clean: stats, models: [{ id: 'm', label: 'Stand-in', scores: measured.scores }, { id: 'x', label: 'Broken', error: 'cannot load' }], gate });
    measured.gate = gate;
    const copy = { id: 'copy', label: 'copies its input', args: [] };
    await cleanInputs({ dir, inputs, bin: 'deep-filter', variants: [copy], run: cleaner(false) });
    const tc = await transcribeAll({ dir, inputs, transcribe: model, variants: [copy] });
    useless = judgeGate([{ id: 'm', label: 'Stand-in', scores: scoreTranscripts(inputs, tc) }], [copy]);
    fs.rmSync(path.join(audioDir(dir, 'copy', 'room'), inputs.conditions[4].clips[0].file));
    await transcribeAll({ dir, inputs, transcribe: model, variants: [copy], done: {} }).catch((err) => (missingFile = err.message));
  } catch (err: any) {
    t.check('UNIT-DENOISE-04', 'a whole measurement on stand-ins runs', false, err.stack);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (measured) {
    const s = measured.scores;
    const v = measured.gate.variants[0].models[0];
    t.check('UNIT-DENOISE-04', 'a whole run on stand-ins: one deep-filter per condition, none again when resumed, its timings kept; before cleaning the stand-in misses half the words under every condition and none clean; after the perfect cleaner none anywhere, so gate G75 passes (noise −100 %, clean ±0, the other voice −100 %)',
      runs.length >= 6 && resumed.length === 0 && measured.stats.dfn3.files === 14 && Math.abs(measured.stats.dfn3.audioSec - 140) < 1e-6 && Math.abs(measured.stats.dfn3.computeSec - 1.4) < 1e-6
        && s.input.clean.wer === 0 && s.input.clean25.clips === 2 && s.input.clean25.wer === 0 && ['noise20', 'noise10', 'quiet', 'room', 'voice10'].every((c) => s.input[c].wer > 30 && s.dfn3[c].wer === 0)
        && s.dfn3.clean.wer === 0 && measured.gate.pass && measured.gate.variant === 'dfn3' && measured.gate.complete && v.noise.cut === 1 && v.clean.change === 0 && v.voice.ok && measured.saves.length >= 1,
      `${runs.length} runs (${resumed.length} on resume); before ${JSON.stringify(Object.fromEntries(Object.entries(s.input).map(([k, x]: [string, any]) => [k, Math.round(x.wer)])))}; after ${JSON.stringify(Object.fromEntries(Object.entries(s.dfn3).map(([k, x]: [string, any]) => [k, Math.round(x.wer)])))}`);
    t.check('UNIT-DENOISE-04', 'a cleaner that changes nothing fails the gate on noise and on the other voice, not on the clean clips; an unfinished run is not complete and cannot pass; a cleaned file that is missing stops the scoring and names it',
      !useless.pass && useless.complete && !useless.variants[0].models[0].noise.ok && useless.variants[0].models[0].clean.ok && !useless.variants[0].models[0].voice.ok
        && !partial.complete && !partial.pass && /audio\/copy\/room\/clip-\d\.wav is missing|audio\\copy\\room\\clip-\d\.wav is missing/.test(missingFile ?? ''),
      `useless: ${JSON.stringify(useless.variants[0].models[0])}; partial complete ${partial.complete}; missing: ${missingFile}`);
    t.check('UNIT-DENOISE-04', 'the report opens with the verdict and the numbers each check needs, gives every condition before and after for each model, names a model that could not run, the cleaner\'s speed, and says where a setting would run: before the final pass, never before voice detection',
      ['# Noise removal before transcription (#75): unit', '## Gate G75: PASS (DeepFilterNet 3)', 'needs −33 %', 'at most +0.5', '### Stand-in', '| noise, SNR 10 dB | 2 |', 'another person talking, 10 dB quieter', 'clean, the same clips as below', 'Could not run: cannot load', '100× real time', 'before the final pass', 'Never before voice detection', '#78']
        .every((x) => report.includes(x)),
      `${report.length} chars; ${report.split('\n').find((l) => l.startsWith('## Gate'))}`);
  }

  // UNIT-DENOISE-05: the command line.
  const d = denoiseArgs([]);
  const some = denoiseArgs(['--steps', 'score, export', '--models', 'canary-1b-v2', '--label', 'Mac M5/1', '--clips', '2', '--jobs', '0']);
  let unknown = '';
  try {
    denoiseArgs(['--steps', 'export,denoise']);
  } catch (err: any) {
    unknown = err.message;
  }
  t.check('UNIT-DENOISE-05', 'the command line: by default Canary and Parakeet Ultra through every step on the suite\'s 100 / 25 clips; steps run in their own order whatever the order typed; an unknown step is refused; the label is made safe for a folder name; sizes and jobs are kept in range',
    d.models.join() === 'canary-1b-v2,parakeet-ultra' && GATE_MODELS.every((id) => findModel(id)) && d.steps.join() === 'export,clean,score' && d.sizes.accuracy === 100 && d.sizes.robustness === 25 && d.jobs >= 1
      && some.steps.join() === 'export,score' && some.models.join() === 'canary-1b-v2' && some.label === 'Mac-M5-1' && some.sizes.accuracy === 5 && some.jobs === 1 && /Unknown step "denoise"/.test(unknown),
    `${JSON.stringify({ models: d.models, steps: d.steps, jobs: d.jobs })}; ${JSON.stringify({ steps: some.steps, label: some.label })}; ${unknown}`);

  // UNIT-DENOISE-06..10: what the review of #80 found: a stopped run, every clip selected, a resumed run, long command
  // lines, audio made again. Each on the same six clips, in a run folder of its own.
  const fresh = (sizes = { accuracy: 4, robustness: 2 }) => {
    const at = scratch('denoise-run');
    return { at, inputs: exportInputs({ clips, load, dir: at, sizes, pitch: pitchOf }) };
  };
  const copier = (calls: string[][], { failAfter = Infinity } = {}) => async (_bin, args) => {
    calls.push(args);
    const out = args[args.indexOf('-o') + 1];
    const files = args.slice(args.indexOf('-o') + 2);
    files.forEach((f, i) => {
      if (i >= failAfter) throw new Error('deep-filter was stopped'); // as Ctrl-C: some files written, the rest not
      fs.copyFileSync(f, path.join(out, path.basename(f)));
    });
    return files.map((f) => `Enhanced audio file ${f} in 0.10 (RTF: 0.01)`).join('\n');
  };
  const runDirs: string[] = [];
  try {
    // UNIT-DENOISE-06: a stopped run leaves no half file that a resumed run would take as done.
    const r6 = fresh();
    runDirs.push(r6.at);
    const variant = [VARIANTS[0]];
    const stopped = await cleanInputs({ dir: r6.at, inputs: r6.inputs, bin: 'deep-filter', variants: variant, jobs: 1, run: copier([], { failAfter: 1 }) }).then(() => 'went on', (err) => err.message);
    const cleanOut = audioDir(r6.at, 'dfn3', 'clean');
    const leftAfterStop = fs.readdirSync(cleanOut);
    const calls6: string[][] = [];
    await cleanInputs({ dir: r6.at, inputs: r6.inputs, bin: 'deep-filter', variants: variant, jobs: 1, run: copier(calls6) });
    const leftAfterResume = fs.readdirSync(cleanOut);
    const inputFile = path.join(audioDir(r6.at, 'input', 'quiet'), r6.inputs.conditions[1].clips[0].file);
    const whole = fs.readFileSync(inputFile);
    fs.rmSync(inputFile);
    fs.writeFileSync(`${inputFile}.part`, whole.subarray(0, 44)); // an export stopped mid-file
    exportInputs({ clips, load, dir: r6.at, sizes: { accuracy: 4, robustness: 2 }, pitch: pitchOf });
    const rewritten = fs.readFileSync(inputFile);
    const big = 'x'.repeat(60);
    const output = await runProgram(process.execPath, ['-e', `for (let i = 0; i < 20000; i++) process.stderr.write('line ' + i + ' ${big}\\n'); console.log('last line');`]);
    const printed = output.split('\n').filter((l) => l.startsWith('line ')).length;
    // Output that comes after the program's exit, through a process that shares its pipes: 'exit' would miss it, 'close' waits for it.
    const late = await runProgram(process.execPath, ['-e', `require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => console.error("late line"), 300)'], { stdio: 'inherit' }).unref()`]);
    t.check('UNIT-DENOISE-06', 'a stopped run leaves no half file: deep-filter writes into a temporary folder and only a finished batch moves into place, so after a stop the clean folder has none of the batch, and the resumed run removes the leftover and cleans every file; an export writes through a temporary name; a program\'s whole output is kept, its last line too (read at close, not at exit)',
      stopped === 'deep-filter was stopped' && leftAfterStop.every((f) => f.startsWith('.part-')) && calls6.length >= 6 && leftAfterResume.length === 4 && !leftAfterResume.some((f) => f.startsWith('.part-'))
        && rewritten.equals(whole) && !fs.existsSync(`${inputFile}.part`) && printed === 20000 && output.includes('last line') && late.includes('late line'),
      `stopped: ${stopped}, left ${JSON.stringify(leftAfterStop)}; resumed: ${calls6.length} runs, ${leftAfterResume.length} files; export rewrote ${rewritten.length} bytes (${whole.length} whole); output ${printed} of 20000 lines, the line after exit ${late.includes('late line') ? 'kept' : 'lost'}`);

    // UNIT-DENOISE-07: with every clip in the accuracy selection the other voice is still there; with every clip in the robustness selection there is none, and the export says so.
    const r7 = fresh({ accuracy: 6, robustness: 2 });
    runDirs.push(r7.at);
    const voiced = (r7.inputs.conditions.find((c) => c.id === 'voice10') as (typeof r7.inputs.conditions)[number]).clips;
    const same = voiced.filter((c) => fs.readFileSync(path.join(audioDir(r7.at, 'input', 'voice10'), c.file)).equals(fs.readFileSync(path.join(audioDir(r7.at, 'input', 'clean'), c.file))));
    const r7b = scratch('denoise-run');
    runDirs.push(r7b);
    let noVoice = '';
    try {
      exportInputs({ clips, load, dir: r7b, sizes: { accuracy: 6, robustness: 6 }, pitch: pitchOf });
    } catch (err: any) {
      noVoice = err.message;
    }
    t.check('UNIT-DENOISE-07', 'every clip in the accuracy selection (--clips 883 on FLEURS): the other voice comes from outside the robustness clips, so no voice10 file equals its clean one; every clip in the robustness selection: no other voice exists and the export stops with an error, not a clean file under the other voice\'s name',
      voiced.length === 2 && voiced.every((c) => (c.voices ?? []).length > 0 && (c.voices ?? []).every((v) => !voiced.some((x) => x.file === v))) && same.length === 0 && /No other voice for clip-/.test(noVoice),
      `voices ${JSON.stringify(voiced.map((c) => c.voices))}; ${same.length} equal to clean; all robust: ${noVoice}`);

    // UNIT-DENOISE-08: a resumed run keeps its own clip counts (one made with --clips 20 --robust 8).
    const clipsOf = (n: number) => Array.from({ length: n }, (_, i) => ({ file: `${i}.wav`, ref: 'x', seconds: 1 }));
    const had = { schema: 1 as const, dataset: 'x', conditions: [{ id: 'clean', label: 'clean', clips: clipsOf(20) }, { id: 'noise20', label: 'noise', clips: clipsOf(8) }] };
    const resumedSizes = runSizes(had, denoiseArgs(['--name', 'x']));
    let refusedSizes = '';
    try {
      runSizes(had, denoiseArgs(['--name', 'x', '--clips', '100']));
    } catch (err: any) {
      refusedSizes = err.message;
    }
    const sameSizes = runSizes(had, denoiseArgs(['--clips', '20', '--robust', '8']));
    const newRun = runSizes(null, denoiseArgs(['--clips', '30', '--robust', '10']));
    t.check('UNIT-DENOISE-08', 'resuming with --name alone keeps the run\'s own clips (20 / 8, not the default 100 / 25); asking a run for other sizes is refused; the same sizes again are fine; a new run takes the sizes asked for',
      resumedSizes.accuracy === 20 && resumedSizes.robustness === 8 && /made with --clips 20 --robust 8/.test(refusedSizes) && sameSizes.accuracy === 20 && sameSizes.robustness === 8 && newRun.accuracy === 30 && newRun.robustness === 10,
      `resumed ${JSON.stringify(resumedSizes)}; --clips 100: ${refusedSizes}; new ${JSON.stringify(newRun)}`);

    // UNIT-DENOISE-09: long command lines go out in batches.
    const paths = Array.from({ length: 300 }, (_, i) => `C:\\Users\\someone\\Documents\\local_word_transcriptor\\benchmarks\\denoise\\2026-12-17_14-00_win\\audio\\input\\clean\\${String(i).padStart(20, '0')}.wav`);
    const groups = batches(paths, 8000);
    const r9 = fresh();
    runDirs.push(r9.at);
    const calls9: string[][] = [];
    await cleanInputs({ dir: r9.at, inputs: r9.inputs, bin: 'deep-filter', variants: [VARIANTS[0]], jobs: 2, run: copier(calls9), maxChars: 1 });
    const cleaned9 = r9.inputs.conditions.every((c) => c.clips.every((x) => fs.existsSync(path.join(audioDir(r9.at, 'dfn3', c.id), x.file))));
    t.check('UNIT-DENOISE-09', '300 Windows paths of ~130 characters (39,000 in all, over the 32,767 a Windows command line holds) go out in groups of at most 8,000 characters, every path once and in order; a path longer than the limit goes alone; cleaning with a tiny limit runs one deep-filter per file and cleans them all',
      groups.length > 1 && groups.every((g) => g.reduce((n, f) => n + f.length + 1, 0) <= 8000) && groups.flat().join() === paths.join() && batches(['a'.repeat(50)], 10).length === 1 && batches([], 10).length === 0
        && calls9.length === 14 && calls9.every((a) => a.slice(a.indexOf('-o') + 2).length === 1) && cleaned9,
      `${groups.length} groups of ${groups.map((g) => g.length).join('/')} paths; tiny limit: ${calls9.length} runs, all cleaned ${cleaned9}`);

    // UNIT-DENOISE-10: audio made again is transcribed again.
    const heard: number[] = [];
    const counting = async (samples: Float32Array) => {
      heard.push(samples.length);
      return { hyp: `${samples.length} samples`, ms: 1 };
    };
    const t1 = await transcribeAll({ dir: r9.at, inputs: r9.inputs, transcribe: counting, variants: [VARIANTS[0]] });
    const firstPass = heard.length;
    await transcribeAll({ dir: r9.at, inputs: r9.inputs, transcribe: counting, variants: [VARIANTS[0]], done: t1 });
    const secondPass = heard.length - firstPass;
    const remade = path.join(audioDir(r9.at, 'dfn3', 'noise10'), r9.inputs.conditions[2].clips[0].file);
    const oldHyp = t1.dfn3.noise10[path.basename(remade)];
    saveWav(remade, benchSilence(0.5)); // cleaned again, by another build
    await transcribeAll({ dir: r9.at, inputs: r9.inputs, transcribe: counting, variants: [VARIANTS[0]], done: t1 });
    const thirdPass = heard.length - firstPass - secondPass;
    const newHyp = t1.dfn3.noise10[path.basename(remade)];
    t.check('UNIT-DENOISE-10', 'each transcript keeps a hash of the audio it heard: a resumed run transcribes nothing again, but a file made again (cleaned by another build) is transcribed again and its new text replaces the old',
      firstPass === 2 * 14 && secondPass === 0 && thirdPass === 1 && Object.values(t1.dfn3.clean).every((h: any) => /^[0-9a-f]{16}$/.test(h.audio)) && newHyp.hyp === '8000 samples' && newHyp.audio !== oldHyp.audio,
      `passes: ${firstPass}, ${secondPass}, ${thirdPass}; ${oldHyp.hyp} (${oldHyp.audio}) → ${newHyp.hyp} (${newHyp.audio})`);

    // UNIT-DENOISE-11..14: sherpa-onnx's denoisers, the follow-up of #75: their models, their command line, the program
    // on a stand-in denoiser, and the results and report of a run that has them. No model is downloaded or run here.
    try {
      // UNIT-DENOISE-11: the models: downloaded once, used only if their SHA-256 matches, an archive unpacked.
      const store = scratch('denoise-models');
      runDirs.push(store);
      const onnx = Buffer.from('stand-in onnx');
      const archive = Buffer.from('stand-in archive');
      const hash = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
      SHERPA_DENOISERS.models['test-onnx'] = { asset: 'test.onnx', mb: 0, sha256: hash(onnx), files: { model: 'test.onnx' } };
      SHERPA_DENOISERS.models['test-tar'] = { asset: 'test.tar.bz2', mb: 0, sha256: hash(archive), files: { enroll: 'test/enroll.onnx', chunk: 'test/chunk.onnx' } };
      const got: string[] = [];
      const unpacked: string[] = [];
      const fetchTo = (b: Buffer) => async (url: string, file: string) => {
        got.push(path.basename(url));
        fs.writeFileSync(file, b);
      };
      const unpack = (names = ['enroll.onnx', 'chunk.onnx']) => (a: string, folder: string) => {
        unpacked.push(path.basename(a));
        fs.mkdirSync(path.join(folder, 'test'), { recursive: true });
        for (const f of names) fs.writeFileSync(path.join(folder, 'test', f), 'x');
      };
      let single: Record<string, string> = {};
      let again: Record<string, string> = {};
      let tar: Record<string, string> = {};
      let tarAgain: Record<string, string> = {};
      let tampered = '';
      let incomplete = '';
      let unknownModel = '';
      try {
        single = await ensureSherpaModel(store, 'test-onnx', { fetchTo: fetchTo(onnx) });
        again = await ensureSherpaModel(store, 'test-onnx', { fetchTo: fetchTo(onnx) });
        tar = await ensureSherpaModel(store, 'test-tar', { fetchTo: fetchTo(archive), unpack: unpack() });
        tarAgain = await ensureSherpaModel(store, 'test-tar', { fetchTo: fetchTo(archive), unpack: unpack() });
        fs.rmSync(path.join(store, 'denoisers', 'test.onnx'));
        await ensureSherpaModel(store, 'test-onnx', { fetchTo: fetchTo(Buffer.from('tampered')) }).catch((err) => (tampered = err.message));
        fs.rmSync(path.join(store, 'denoisers', 'test'), { recursive: true });
        await ensureSherpaModel(store, 'test-tar', { fetchTo: fetchTo(archive), unpack: unpack(['enroll.onnx']) }).catch((err) => (incomplete = err.message));
        await ensureSherpaModel(store, 'nope').catch((err) => (unknownModel = err.message));
      } finally {
        delete SHERPA_DENOISERS.models['test-onnx'];
        delete SHERPA_DENOISERS.models['test-tar'];
      }
      const needed = [...new Set(VARIANTS.filter(isSherpa).map((v) => v.model))];
      const folder = path.join(store, 'denoisers');
      t.check('UNIT-DENOISE-11', 'sherpa-onnx\'s denoiser models: every model a cleaner needs comes from sherpa-onnx\'s release with a SHA-256; a model is downloaded once into the given folder and used again without a download; an archive is unpacked once, its files given by role; a download that does not match is deleted and refused; an archive without its files is refused, naming them; an unknown model is refused',
        needed.join() === 'dpdfnet8,gtcrn-simple,voxlock-int8' && needed.every((k) => /^[0-9a-f]{64}$/.test(SHERPA_DENOISERS.models[k]?.sha256 ?? '')) && SHERPA_DENOISERS.release.startsWith('https://github.com/k2-fsa/sherpa-onnx/releases/download/')
          && single.model === path.join(folder, 'test.onnx') && again.model === single.model && tar.enroll === path.join(folder, 'test', 'enroll.onnx') && tar.chunk === path.join(folder, 'test', 'chunk.onnx') && tarAgain.chunk === tar.chunk
          && got.join() === 'test.onnx,test.tar.bz2,test.onnx' && unpacked.join() === 'test.tar.bz2,test.tar.bz2'
          && /does not match its SHA-256/.test(tampered) && !fs.existsSync(path.join(folder, 'test.onnx')) && /has no test[\\/]chunk\.onnx/.test(incomplete) && /No denoiser model "nope"/.test(unknownModel),
        `downloads ${got.join(', ')}; unpacked ${unpacked.join(', ')}; tampered: ${tampered}; incomplete: ${incomplete}; ${unknownModel}`);

      // UNIT-DENOISE-12: the cleaners and their command lines.
      const byId = (id: string) => VARIANTS.find((v) => v.id === id) as SherpaVariant;
      const vox = { enroll: '/m/enroll.onnx', chunk: '/m/chunk_int8.onnx' };
      const a1 = sherpaArgs(byId('dpdfnet8-12db'), { model: '/m/dpdfnet8.onnx' }, '/run/clean', 'out', ['a.wav']);
      const a2 = sherpaArgs(byId('voxlock'), vox, '/run/clean', 'out', ['a.wav', 'b.wav']);
      const a3 = sherpaArgs(byId('voxlock-cal'), vox, '/run/clean', 'out', ['a.wav']);
      const a4 = sherpaArgs(byId('gtcrn'), { model: '/m/gtcrn_simple.onnx' }, '/run/clean', 'out', ['a.wav']);
      const p1 = parseSherpaArgs(a1.slice(1));
      const p3 = parseSherpaArgs(a3.slice(1));
      const c1 = denoiserConfig(p1);
      const c3 = denoiserConfig(p3, '/run/clean/a.wav');
      const c4 = denoiserConfig(parseSherpaArgs(a4.slice(1)));
      const refusals = [[], ['--denoiser', 'rnnoise', '-o', 'o'], ['--denoiser', 'voxlock', '--enroll', 'e', '-o', 'o'], ['--denoiser', 'gtcrn', '-o', 'o'], ['--denoiser', 'gtcrn', '--model', 'm', '--atten-lim-db', '6', '-o', 'o'],
        ['--denoiser', 'dpdfnet', '--model', 'm', '--atten-lim-db', '200', '-o', 'o']].map((argv) => {
        try {
          parseSherpaArgs(argv);
          return '';
        } catch (err: any) {
          return err.message;
        }
      });
      const runtime = createRequire(import.meta.url)('sherpa-onnx-node');
      const line = (a: string[]) => [path.basename(a[0]), ...a.slice(1)].join(' ');
      t.check('UNIT-DENOISE-12', 'the cleaners: DeepFilterNet\'s two first, as on 2026-12-17, then DPDFNet-8 as it comes and limited to 12 dB, GTCRN, and VoxLock with the voice from the clip and from its clean recording; each sherpa-onnx cleaner\'s command line for sherpa-denoise.ts, read back the same; one thread on the CPU; refused: no output folder, an unknown denoiser, VoxLock without its chunk model, no model, a limit for GTCRN or over 100 dB; the app\'s sherpa-onnx-node has the denoiser',
        VARIANTS.map((v) => v.id).join() === 'dfn3,dfn3-12db,dpdfnet8,dpdfnet8-12db,gtcrn,voxlock,voxlock-cal' && !isSherpa(VARIANTS[0]) && !isSherpa(VARIANTS[1]) && VARIANTS.slice(2).every(isSherpa)
          && fs.existsSync(SHERPA_DENOISE) && path.basename(SHERPA_DENOISE) === 'sherpa-denoise.ts'
          && line(a1) === 'sherpa-denoise.ts --denoiser dpdfnet --model /m/dpdfnet8.onnx --atten-lim-db 12 -o out a.wav'
          && line(a2) === 'sherpa-denoise.ts --denoiser voxlock --enroll /m/enroll.onnx --chunk /m/chunk_int8.onnx -o out a.wav b.wav'
          && line(a3) === 'sherpa-denoise.ts --denoiser voxlock --enroll /m/enroll.onnx --chunk /m/chunk_int8.onnx --voice-samples /run/clean -o out a.wav'
          && line(a4) === 'sherpa-denoise.ts --denoiser gtcrn --model /m/gtcrn_simple.onnx -o out a.wav'
          && p1.denoiser === 'dpdfnet' && p1.model === '/m/dpdfnet8.onnx' && p1.attenLimDb === 12 && p1.out === 'out' && p1.files.join() === 'a.wav' && p3.voiceSamples === '/run/clean' && p3.enroll === '/m/enroll.onnx'
          && c1.model.numThreads === 1 && c1.model.provider === 'cpu' && c1.model.dpdfnet?.attenuationLimitDb === 12 && !c1.model.gtcrn && !c1.model.voxlock
          && c3.model.voxlock?.voiceSample === '/run/clean/a.wav' && c3.model.voxlock?.chunkModel === '/m/chunk_int8.onnx' && c4.model.gtcrn?.model === '/m/gtcrn_simple.onnx'
          && /-o <folder>/.test(refusals[0]) && /--denoiser is one of gtcrn, dpdfnet, voxlock/.test(refusals[1]) && /--enroll and --chunk/.test(refusals[2]) && /gtcrn needs --model/.test(refusals[3])
          && /DPDFNet's alone/.test(refusals[4]) && /0 to 100/.test(refusals[5]) && typeof runtime.OfflineSpeechDenoiser === 'function',
        `${line(a3)}; refused: ${refusals.join(' / ')}`);

      // UNIT-DENOISE-13: sherpa-denoise.ts on a stand-in denoiser that halves the audio, alone and through cleanInputs.
      const r13 = fresh();
      runDirs.push(r13.at);
      const made: OfflineSpeechDenoiserConfig[] = [];
      const halve = (config: OfflineSpeechDenoiserConfig) => {
        made.push(config);
        return { run: ({ samples, sampleRate }: { samples: Float32Array; sampleRate: number }) => ({ samples: samples.map((v) => v / 2), sampleRate }) };
      };
      const voiceDir = audioDir(r13.at, 'input', 'voice10');
      const cleanDir = audioDir(r13.at, 'input', 'clean');
      const voiced13 = (r13.inputs.conditions.find((c) => c.id === 'voice10') as (typeof r13.inputs.conditions)[number]).clips;
      const paths13 = voiced13.map((c) => path.join(voiceDir, c.file));
      const printed: string[] = [];
      let collected = 0;
      const collect = () => collected++;
      const lines13 = await denoiseFiles(parseSherpaArgs(['--denoiser', 'gtcrn', '--model', 'm', '-o', path.join(r13.at, 'out-a'), ...paths13]), halve, (l) => printed.push(l), collect);
      const collectedShared = collected;
      const shared = made.length;
      const before13 = decodeWav(fs.readFileSync(paths13[0]));
      const after13 = decodeWav(fs.readFileSync(path.join(r13.at, 'out-a', voiced13[0].file)));
      const timings13 = parseTimings(lines13.join('\n'));
      made.length = 0;
      await denoiseFiles(parseSherpaArgs(['--denoiser', 'voxlock', '--enroll', 'e', '--chunk', 'c', '--voice-samples', cleanDir, '-o', path.join(r13.at, 'out-b'), ...paths13]), halve, () => {}, collect);
      const samples13 = made.map((c) => c.model.voxlock?.voiceSample);
      const collectedOwn = collected - collectedShared;
      let noSample = '';
      let wrongRate = '';
      try {
        await denoiseFiles(parseSherpaArgs(['--denoiser', 'voxlock', '--enroll', 'e', '--chunk', 'c', '--voice-samples', path.join(r13.at, 'nowhere'), '-o', path.join(r13.at, 'out-c'), paths13[0]]), halve, () => {}, collect);
      } catch (err: any) {
        noSample = err.message;
      }
      try {
        await denoiseFiles(parseSherpaArgs(['--denoiser', 'gtcrn', '--model', 'm', '-o', path.join(r13.at, 'out-d'), paths13[0]]), () => ({ run: ({ samples }) => ({ samples, sampleRate: 48000 }) }), () => {}, collect);
      } catch (err: any) {
        wrongRate = err.message;
      }
      const calls13: [string, string[]][] = [];
      const inProcess = async (bin: string, args: string[]) => {
        calls13.push([bin, args]);
        return (await denoiseFiles(parseSherpaArgs(args.slice(1)), halve, () => {}, collect)).join('\n');
      };
      const picked13 = VARIANTS.filter((v) => v.id === 'gtcrn' || v.id === 'voxlock-cal');
      const unready = await cleanInputs({ dir: r13.at, inputs: r13.inputs, variants: picked13, run: inProcess }).then(() => 'went on', (err) => err.message);
      const stats13 = await cleanInputs({
        dir: r13.at, inputs: r13.inputs, variants: picked13, sherpaModels: { 'gtcrn-simple': { model: '/m/g.onnx' }, 'voxlock-int8': { enroll: '/m/e.onnx', chunk: '/m/c.onnx' } }, node: '/stand-in/node', jobs: 2, run: inProcess,
      });
      const cleaned13 = picked13.every((v) => r13.inputs.conditions.every((c) => c.clips.every((x) => fs.existsSync(path.join(audioDir(r13.at, v.id, c.id), x.file)))));
      const seconds13 = r13.inputs.conditions.reduce((n, c) => n + c.clips.reduce((m, x) => m + x.seconds, 0), 0);
      const voxCalls = calls13.filter(([, a]) => a.includes('voxlock'));
      t.check('UNIT-DENOISE-13', 'sherpa-denoise.ts: each file cleaned into the folder under its own name as a 16 kHz WAV, with one denoiser for every file, or one per file with that file\'s clean recording as VoxLock\'s voice, the one before collected first; a timing line per file in deep-filter\'s form, read back with the clip\'s length; a missing voice sample and audio at another rate are refused; through cleanInputs, sherpa-onnx\'s cleaners need their model files, run sherpa-denoise.ts through Node, VoxLock\'s voice from the clean clips, every file cleaned and timed',
        shared === 1 && collectedShared === 0 && collectedOwn === paths13.length - 1 && after13.sampleRate === SR && after13.samples.length === before13.samples.length && after13.samples.every((v, i) => Math.abs(v - before13.samples[i] / 2) < 2 / 32768)
          && printed.join() === lines13.join() && timings13.length === paths13.length && timings13[0].file === paths13[0] && timings13.every((x, i) => Math.abs(x.audioSec - voiced13[i].seconds) < 0.01)
          && samples13.join() === voiced13.map((c) => path.join(cleanDir, c.file)).join() && /No voice sample for clip-\d\.wav/.test(noSample) && /48000 Hz/.test(wrongRate)
          && /No model files for gtcrn, voxlock-cal/.test(unready) && calls13.length >= 12 && calls13.every(([bin, a]) => bin === '/stand-in/node' && a[0] === SHERPA_DENOISE)
          && voxCalls.length >= 6 && voxCalls.every(([, a]) => a[a.indexOf('--voice-samples') + 1] === cleanDir && a.includes('/m/c.onnx')) && cleaned13
          && stats13.gtcrn.files === 14 && stats13['voxlock-cal'].files === 14 && Math.abs(stats13.gtcrn.audioSec - seconds13) < 0.2 + 0.01 * seconds13,
        `${shared} denoiser for ${paths13.length} files, ${collectedOwn} collections with voice samples; timings ${JSON.stringify(timings13.map((x) => x.audioSec.toFixed(2)))} for ${voiced13.map((c) => c.seconds.toFixed(2)).join('/')}; ${noSample}; ${wrongRate}; ${unready}; ${calls13.length} runs; gtcrn ${stats13.gtcrn.audioSec.toFixed(2)} s of ${seconds13.toFixed(2)}`);

      // UNIT-DENOISE-14: the results of 2026-12-17 read as they were; a run with sherpa-onnx's cleaners in its report; --variants.
      const saved17 = path.join(ROOT, 'benchmarks', 'denoise', '2026-12-17_16-41_mac-m5');
      const v1 = JSON.parse(fs.readFileSync(path.join(saved17, 'results.json'), 'utf8'));
      const same17 = renderDenoiseReport(v1) === fs.readFileSync(path.join(saved17, 'report.md'), 'utf8');
      const up = upgradeResult(v1);
      const report14 = (variants: Variant[], deepFilter: boolean) => {
        const models = v1.models.map((m) => ({ ...m, scores: Object.fromEntries([...Object.entries(m.scores), ...variants.map((v) => [v.id, m.scores.input])]) }));
        return renderDenoiseReport({
          ...up, cleaning: { variants, ...(deepFilter ? { deepFilter: { version: '0.5.6', build: 'stand-in' } } : {}), sherpaOnnx: '2.0.1' }, models,
          clean: { ...v1.clean, voxlock: { files: 225, audioSec: 2250, computeSec: 450 } }, gate: judgeGate(models, variants),
        });
      };
      const mixed = report14(VARIANTS.filter((v) => ['dfn3-12db', 'dpdfnet8-12db', 'voxlock', 'voxlock-cal'].includes(v.id)), true);
      const alone = report14(VARIANTS.filter((v) => v.id === 'gtcrn'), false);
      const all = denoiseArgs([]).variants.map((v) => v.id).join();
      const two = denoiseArgs(['--variants', 'voxlock, dfn3']).variants.map((v) => v.id).join();
      let strange = '';
      try {
        denoiseArgs(['--variants', 'rnnoise']);
      } catch (err: any) {
        strange = err.message;
      }
      t.check('UNIT-DENOISE-14', 'the results of 2026-12-17 (schema 1) give their report.md again, byte for byte, and read as a run cleaned by deep-filter alone; a run with sherpa-onnx\'s cleaners names sherpa-onnx-node and its models, each cleaner\'s command, its speed on one thread, where VoxLock\'s voice comes from and that a setting would take it from the speaker profile, and judges each cleaner; deep-filter is named only when one of its cleaners ran; --variants picks cleaners in their own order and refuses an unknown one',
        same17 && up.schema === 2 && up.cleaning.variants.map((v) => v.id).join() === 'dfn3,dfn3-12db' && up.cleaning.deepFilter?.version === '0.5.6' && !('deepFilter' in up)
          && ['sherpa-onnx-node 2.0.1', 'dpdfnet8.onnx, sherpa-onnx-voxlock-int8.tar.bz2', 'deep-filter 0.5.6 (stand-in)', '`sherpa-denoise --denoiser dpdfnet --model dpdfnet8.onnx --atten-lim-db 12 -o <out> <files>`',
            '`sherpa-denoise --denoiser voxlock --enroll enroll.onnx --chunk chunk_int8.onnx --voice-samples <clean clips> -o <out> <files>`', '5× real time in one sherpa-onnx process on one thread (200 ms per second of audio',
            'VoxLock keeps the voice of a 3 s sample', 'from the mic\'s speaker profile', '**VoxLock, the voice from the clip: fail**', '**VoxLock, the voice from a clean recording: fail**', '| DPDFNet-8, at most 12 dB less |'].every((x) => mixed.includes(x))
          && alone.includes('**Cleaning:** sherpa-onnx\'s denoisers') && alone.includes('gtcrn_simple.onnx') && !alone.includes('deep-filter 0.5.6') && !alone.includes('speaker profile:')
          && all === 'dfn3,dfn3-12db,dpdfnet8,dpdfnet8-12db,gtcrn,voxlock,voxlock-cal' && two === 'dfn3,voxlock' && /Unknown cleaner "rnnoise"/.test(strange),
        `the 2026-12-17 report ${same17 ? 'the same' : 'differs'}; ${mixed.split('\n').filter((l) => l.includes('sherpa')).slice(0, 2).join(' / ')}; ${strange}`);
    } catch (err: any) {
      t.check('UNIT-DENOISE-11', 'the sherpa-onnx cases run', false, err.stack);
    }
  } catch (err: any) {
    t.check('UNIT-DENOISE-06', 'the review\'s cases run', false, err.stack);
  } finally {
    for (const at of runDirs) fs.rmSync(at, { recursive: true, force: true });
    fs.rmSync(set, { recursive: true, force: true });
  }
}

// ---------- the stress tier's memory check (#48) ----------
{
  // The server in the 3.9-hour meeting of the stress run on c10baf5, one sample per 10 min of meeting: a rise of 165 MB
  // after the break that comes back down, which a straight line through the samples read as 29 MB per hour.
  const hump = [276, 271, 291, 278, 292, 322, 298, 325, 358, 317, 344, 422, 392, 431, 435, 436, 397, 413, 414, 389, 372, 350, 296, 284]
    .map((value, i) => ({ at: (i + 1) * 600 - 10, value }));
  const h = memoryCheck(hump, 1800);
  // As long, with ups and downs, over a floor that rises 15 MB per hour.
  const leak = hump.map(({ at }, i) => ({ at, value: 280 + (15 * at) / 3600 + [0, 30, 10, 60, 20][i % 5] }));
  const l = memoryCheck(leak, 1800);
  // 40 minutes after warm-up: each window is a third of it.
  const short = Array.from({ length: 40 }, (_, i) => ({ at: 600 + i * 60, value: 200 + (i % 7) }));
  const s = memoryCheck(short, 600);
  t.check('UNIT-MEM-01', 'the stress tier\'s memory check: a rise that comes back down is not growth, a rising floor is; a short run judges its thirds',
    h.from === 278 && h.to === 284 && h.peak === 436 && h.peakOver === 144 && h.perHour < 10 && l.growth > 30 && l.perHour > 10
      && s.span < 1 && s.growth === 0 && memoryCheck(short.slice(0, 5), 600).span === 0,
    `hump: low point ${h.from} → ${h.to} MB, ${h.perHour.toFixed(1)} MB/h, peak ${h.peakOver} MB above the first 30 min; `
      + `rising floor: ${l.from.toFixed(0)} → ${l.to.toFixed(0)} MB, ${l.perHour.toFixed(1)} MB/h; short: ${s.growth} MB over ${s.span.toFixed(2)} h`);
}

{
  // The server in the soak of the stress run on 36453f3 (2026-11-08), its resident size once a minute for 2 hours: flat
  // at ~210 MB, but three minutes at 126–131 MB while the loop was silent, 57 minutes in (macOS took back memory the
  // server had freed when another process needed it). The low point of the first 30 minutes after warm-up is that dip.
  const soak = [194, 231, 193, 197, 208, 236, 196, 200, 209, 207, 204, 197, 193, 243, 205, 210, 184, 176, 148, 140, 194, 196, 201, 240, 205, 207, 207, 211, 216, 210,
    214, 211, 251, 248, 212, 216, 216, 205, 201, 201, 251, 212, 248, 213, 216, 254, 208, 244, 192, 204, 194, 187, 199, 209, 210, 200, 126, 131, 131, 130,
    187, 178, 193, 197, 204, 193, 201, 203, 241, 201, 206, 208, 210, 208, 204, 247, 210, 210, 210, 210, 202, 201, 209, 210, 213, 211, 249, 209, 209, 245,
    212, 213, 215, 221, 219, 214, 214, 214, 214, 214, 215, 216, 210, 216, 216, 254, 215, 214, 221, 219, 218, 215, 214, 214, 215, 252, 215, 215, 215, 215]
    .map((value, i) => ({ at: (i + 1) * 60, value }));
  const d = memoryCheck(soak, 1800);
  // The same with the floor rising 30 MB per hour after warm-up: a leak under the same dip still fails.
  const rising = memoryCheck(soak.map(({ at, value }) => ({ at, value: value + (30 * Math.max(0, at - 1800)) / 3600 })), 1800);
  t.check('UNIT-MEM-02', 'the stress tier\'s memory check: a dip in the first 30 minutes is no floor (the soak of 2026-11-08 passes), a floor rising 30 MB per hour under the same dip still fails',
    d.from === 131 && d.growth > 50 && d.midGrowth <= 10 && d.rise <= 10 && serverMemoryOk(d) && rising.rise > 30 && rising.perHour > 10 && !serverMemoryOk(rising),
    `soak: low point ${d.from} → ${d.to} MB, median ${d.fromMid} → ${d.toMid} MB, risen ${d.rise} MB, ok ${serverMemoryOk(d)}; rising floor: risen ${rising.rise.toFixed(0)} MB, ${rising.perHour.toFixed(1)} MB/h, ok ${serverMemoryOk(rising)}`);
}

{
  // What `top -l 1 -pid <pid> -stats pid,mem` prints on macOS: a header, then the process's physical footprint.
  const top = (mem) => `Processes: 612 total, 3 running, 609 sleeping, 3121 threads\n2026/11/09 10:00:00\nLoad Avg: 2.10, 2.31, 2.40\nPhysMem: 23G used (2961M wired, 1203M compressor), 412M unused.\n\nPID    MEM\n4242   ${mem}\n`;
  const read = ['210M', '2048K', '1.5G', '345M+', '12M-', '900B'].map((x) => parseTopMem(top(x), 4242));
  t.check('UNIT-MEM-03', 'the stress tier reads a process\'s physical footprint from top: M, K, G and B, with or without the + or - of a change; no row for the process: null',
    JSON.stringify(read) === '[210,2,1536,345,12,0]' && parseTopMem(top('210M'), 4243) === null && parseTopMem('', 4242) === null && parseTopMem('PID MEM\n4242 n/a\n', 4242) === null,
    JSON.stringify(read));
}

{
  // A server started as the stress tier's 8× meetings start it (§14.5 #22): Node takes the cap from NODE_OPTIONS (a
  // wrong flag there stops it), V8's heap limit drops by the young generation it gives up (3 × 48 MB where the default
  // semi-space is 64 MB, as on the stress runs' Mac), and a burst of short-lived objects keeps it at 32 MB.
  const probe = `const v8 = require('node:v8'); const keep = []; for (let i = 0; i < 60000; i++) keep.push({ i, s: 'x'.repeat(40) });
    const newSpace = () => v8.getHeapSpaceStatistics().find((x) => x.space_name === 'new_space').space_size;
    const live = []; let most = 0; const t0 = Date.now();
    const tick = () => { const b = []; for (let i = 0; i < 300; i++) b.push({ i, text: 'cuvânt ' + i }); live.push(b); if (live.length > 20) live.shift();
      most = Math.max(most, newSpace()); if (Date.now() - t0 < 1500) setTimeout(tick, 1);
      else console.log(JSON.stringify({ newSpace: Math.round(most / 1048576), limit: Math.round(v8.getHeapStatistics().heap_size_limit / 1048576) })); };
    tick();`;
  const runProbe = (nodeOptions: string) => new Promise<any>((resolve) => execFile(process.execPath, ['-e', probe], { env: { ...process.env, NODE_OPTIONS: nodeOptions }, timeout: 20000 },
    (err, stdout) => resolve(err ? { error: err.message.split('\n')[0] } : JSON.parse(stdout))));
  const [capped, plain] = await Promise.all([runProbe(capYoungGeneration('')), runProbe('')]);
  const joined = capYoungGeneration('--trace-warnings');
  t.check('UNIT-MEM-04', 'the stress tier\'s 8× meetings cap the server\'s young generation: Node takes the cap from NODE_OPTIONS (the heap limit drops), the young generation stays ≤ 32 MB, other options are kept',
    !capped.error && !plain.error && capped.newSpace <= 32 && capped.limit < plain.limit && joined === '--trace-warnings --max-semi-space-size=16' && capYoungGeneration('') === '--max-semi-space-size=16',
    `capped: ${JSON.stringify(capped)}; uncapped: ${JSON.stringify(plain)}; ${joined}`);
}

{
  // The server's footprint in the two 8× meetings of 2026-11-15 on c04f23f, every sample (one per 80 s of meeting).
  // The meeting: the presentation's 20 s pieces make a native burst 232 MB above the first 30 minutes (peak 451 MB),
  // gone ten minutes later, and its floor rose 16 MB in 3.4 h; a fixed 200 MB failed it (§14.5 #25). The 3 mics: a
  // burst at a dropout of the flaky mic, 100 minutes in, after which memory stays ~65 MB up to the end; its windows'
  // middles are 1 h apart, where the old rate read its 15 MB as 15 MB per hour.
  const sample = (value: number, i: number) => ({ at: 83.8 + i * 80, value });
  const meet = [
    220, 233, 241, 253, 256, 256, 256, 238, 210, 190, 206, 205, 206, 220, 219, 225, 226, 227, 224, 230, 233, 243, 219, 262, 264, 268, 253, 255, 257, 255,
    228, 205, 238, 240, 217, 199, 191, 194, 188, 218, 209, 194, 191, 214, 227, 226, 214, 215, 226, 226, 226, 226, 226, 227, 230, 232, 214, 395, 352, 288,
    288, 451, 451, 391, 330, 225, 199, 215, 433, 436, 385, 385, 342, 279, 197, 196, 197, 198, 203, 190, 197, 196, 196, 236, 232, 236, 191, 173, 148, 148,
    148, 148, 148, 147, 147, 147, 147, 189, 189, 214, 211, 212, 212, 212, 206, 204, 195, 197, 218, 198, 198, 200, 199, 202, 199, 202, 199, 201, 199, 204,
    202, 202, 204, 202, 203, 202, 204, 206, 203, 202, 202, 205, 202, 203, 209, 207, 211, 259, 260, 259, 257, 224, 227, 224, 224, 214, 216, 217, 216, 214,
    222, 218, 219, 220, 219, 224, 225, 227, 235, 236, 239, 236, 236, 236, 239, 240, 244, 243, 243, 246, 223, 226, 226, 213, 216, 214,
  ].map(sample);
  const mic3 = [
    239, 240, 240, 240, 286, 262, 233, 245, 242, 192, 192, 184, 364, 396, 321, 227, 208, 209, 199, 195, 210, 208, 193, 198, 199, 221, 209, 196, 211, 200,
    206, 192, 200, 197, 193, 185, 194, 217, 219, 197, 199, 196, 216, 206, 189, 200, 200, 187, 189, 191, 194, 192, 341, 364, 366, 320, 264, 192, 196, 193,
    194, 194, 217, 218, 192, 200, 194, 219, 219, 195, 195, 225, 207, 310, 406, 360, 268, 277, 283, 283, 284, 286, 256, 262, 262, 266, 266, 267, 266, 264,
  ].map(sample);
  const m = memoryCheck(meet, 1800);
  const c = memoryCheck(mic3, 1800);
  // The meeting with the presentation's burst twice as high: a peak > 400 MB above fails, though memory comes back.
  const tall = memoryCheck(meet.map(({ at, value }) => ({ at, value: value > 300 ? 2 * value : value })), 1800);
  // The 3 mics with their last 15 minutes back at the level before the burst: they pass, so the step is all that fails.
  const settled = memoryCheck(mic3.map(({ at, value }, i) => ({ at, value: at > 6300 ? 200 + (i % 3) * 10 : value })), 1800);
  const words = (x: ReturnType<typeof memoryCheck>) => `risen ${x.rise} MB, ${x.perHour.toFixed(1)} MB/h, peak ${x.peakOver} MB above, last 10 min ${x.back >= 0 ? '+' : ''}${x.back} MB, ok ${serverMemoryOk(x)}`;
  t.check('UNIT-MEM-05', 'the stress tier\'s memory check on the meetings of 2026-11-15: a peak that comes back down passes up to 400 MB above, memory left > 50 MB up after it fails; a short run\'s rise is spread over 2 h',
    serverMemoryOk(m) && m.rise === 16 && m.peakOver === 232 && m.back === 4
      && !serverMemoryOk(c) && c.rise === 15 && c.perHour === 7.5 && c.peakOver === 207 && c.back === 65
      && !serverMemoryOk(tall) && tall.peakOver > 400 && tall.back === 4
      && serverMemoryOk(settled) && settled.back <= 50,
    `meeting: ${words(m)}; 3 mics: ${words(c)}; burst doubled: ${words(tall)}; 3 mics settled: ${words(settled)}`);
}

{
  // What `--only` arrives as from a pasted command (§14.5 #26): on 2026-11-15 the soak group's name with a U+2028 after
  // it, which named no group, and the run passed with no test. (The name is spelled apart: STATIC-03 reads it as an id.)
  const group = ['STRESS', 'SOAK'].join('-');
  const pasted = [`${group}\u2028`, ` ${group} `, `${group}\u00a0`, `\u200b${group}\ufeff`, `${group}\r`, `${group}\u2029`];
  t.check('UNIT-ONLY-01', 'the runner\'s --only without the spaces and invisible characters a pasted command carries (a line separator after the soak group ran no test); no value stays none',
    pasted.every((x) => typedValue(x) === group) && typedValue('ui') === 'ui' && typedValue(null) === null && typedValue(undefined) === null,
    pasted.map((x) => JSON.stringify(typedValue(x))).join(', '));
}

{
  // A server that cannot load its model stays up, for the page to say so and offer the download. startServer() threw
  // and left it running, with its scratch folder: after the full tier of 2026-12-17, on a Mac whose models were gone,
  // three test servers were still listening (§12). Here a server finds no model (an empty models folder) and downloads
  // nothing (the loudness detector needs no file). os.tmpdir() is this test's own folder while the server starts, so
  // the scratch folder startServer() makes there is the only thing that can be left in it.
  const tmp = scratch('serve');
  const outer = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  const port = await freePort();
  const error: Error | null = await startServer({ env: { PORT: String(port), MODELS_DIR: path.join(tmp, 'models'), BUNDLED_MODELS_DIR: undefined, AUTO_INSTALL: undefined, VAD: 'energy' }, timeoutMs: 30000 })
    .then((server) => server.stop().then(() => null), (err) => err);
  if (outer === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = outer;
  const answers = await new Promise<boolean>((resolve) => {
    const probe = net.connect(port, '127.0.0.1');
    probe.once('connect', () => (probe.destroy(), resolve(true)));
    probe.once('error', () => resolve(false));
  });
  if (answers) { // the leak is back: stop that server, the only program listening on this port
    const pids = await new Promise<string>((resolve) => execFile('lsof', ['-nP', '-ti', `tcp:${port}`, '-sTCP:LISTEN'], (_err, stdout) => resolve(stdout ?? '')));
    for (const pid of pids.split('\n').filter(Boolean)) process.kill(Number(pid), 'SIGKILL');
  }
  const left = fs.readdirSync(tmp).filter((name) => name.startsWith('transcriber-server-'));
  fs.rmSync(tmp, { recursive: true, force: true });
  t.check('UNIT-SERVE-01', 'a test server that cannot load its model (none is downloaded) is stopped, and its scratch folder removed, before startServer() throws: nothing is left listening; the error says why in one line',
    /^server failed: ✖ .*is not downloaded/.test(error ? whyNotStarted(error) : '') && !answers && !left.length,
    `${error ? whyNotStarted(error) : 'the server started'}; its port ${answers ? 'still answers' : 'is closed'}; scratch folders left: ${left.length}`);
}

{
  // A block of 20 solo lines (1.0–1.4 s after the speech) and two people talking over each other once or twice (their
  // lines wait for each other, D5: 9 s). The p95 of all lines moves from the solo lines to the waiting ones with one
  // more overlap; the solo lines' p95 does not, and still catches solo lines that all came 0.8 s later (§14.5 #23).
  const block = (t0: number, { overlaps = 1, later = 0 } = {}) => {
    const items: any[] = [];
    const lines: any[] = [];
    const words = ['raportul', 'bugetul', 'contractul', 'furnizorul', 'serverul'];
    for (let i = 0; i < 20; i++) {
      const s = t0 + i * 5;
      const text = `${words[i % 5]} numărul ${'abcdefghijklmnopqrstuvwxyz'[i]}${i} trebuie verificat mâine dimineață`;
      items.push({ home: 0, solo: true, first: true, text, at: [[s, s + 3], [s + 0.15, s + 3.15]] });
      lines.push({ mic: 0, start: s, end: s + 3, text, ms: 30, sentSec: s + 3 + 1 + i * 0.02 + later });
    }
    for (let k = 0; k < overlaps; k++) {
      const s = t0 + 110 + k * 10;
      const [a, b] = ['întârzierea vine de la vama portului', 'clienții cer oferta nouă până vineri'];
      items.push({ home: 0, solo: false, text: a, at: [[s, s + 3], [s + 0.15, s + 3.15]] }, { home: 1, solo: false, text: b, at: [[s + 1.15, s + 4.15], [s + 1, s + 4]] });
      lines.push({ mic: 0, start: s, end: s + 3, text: a, ms: 30, sentSec: s + 12 }, { mic: 1, start: s + 1, end: s + 4, text: b, ms: 30, sentSec: s + 13 });
    }
    return { items, lines };
  };
  const parts = { R: block(0), more: block(1000, { overlaps: 2 }), later: block(2000, { later: 0.8 }) };
  const all = Object.values(parts);
  const j = judge(all.flatMap((x) => x.items), all.flatMap((x) => x.lines), { groups: [{ name: 'R', start: 0, end: 200 }, { name: 'more', start: 1000, end: 1200 }, { name: 'later', start: 2000, end: 2200 }] });
  const [R, more, later] = j.groups as any[];
  const p2 = (x: number) => x.toFixed(2);
  t.check('UNIT-JUDGE-01', 'keeping up is judged on solo lines: one more overlap moves the p95 of all lines from 1.4 to 9 s but not the solo lines\' (it keeps up); solo lines all 0.8 s later do not keep up',
    R.delayP95 < 1.5 && more.delayP95 === 9 && Math.abs(R.soloDelayP95 - more.soloDelayP95) < 0.01 && later.soloDelayP95 - R.soloDelayP95 > 0.7
      && keepsUp(R, more) && !keepsUp(R, later) && R.lines === 22 && more.lines === 24,
    `p95 all/solo: R ${p2(R.delayP95)}/${p2(R.soloDelayP95)} s, one more overlap ${p2(more.delayP95)}/${p2(more.soloDelayP95)} s, 0.8 s later ${p2(later.delayP95)}/${p2(later.soloDelayP95)} s; `
      + `keeps up: ${keepsUp(R, more)}, ${keepsUp(R, later)}`);
}

{
  // macOS's thermal pressure (§14.5 #24), as `notifyutil -g com.apple.system.thermalpressurelevel` prints it. The
  // stress groups whose speed is judged wait for it to be nominal before they start, and a speed check that fails
  // while it was heavy (2 or more) is a known limit: in the heat of 2026-11-11 the model took 5–10× longer.
  const parsed = ['com.apple.system.thermalpressurelevel 0\n', 'com.apple.system.thermalpressurelevel 2', 'com.apple.system.thermalstate 2', ''].map(parseThermal);
  const reader = (levels: (number | null)[]) => { let i = 0; return async () => levels[Math.min(i++, levels.length - 1)] as number | null; };
  const cooled = await coolDown({ read: reader([2, 1, 0]), pauseMs: 1 });
  const stillHot = await coolDown({ read: reader([2]), pauseMs: 5, maxMin: 0.001 });
  const unread = await coolDown({ read: reader([null]), pauseMs: 1 });
  const samples = [{ at: 0, level: 0 }, { at: 600, level: 1 }, { at: 1200, level: 2 }, { at: 1800, level: 1 }, { at: 2400, level: null }];
  const ins = [heatIn(samples, 0, 1200), heatIn(samples, 1000, 1900), heatIn(samples, 2400, 3000), heatIn([], 0, 10)];
  const here = await thermalPressure();
  t.check('UNIT-HEAT-01', 'macOS\'s thermal pressure: read from notifyutil\'s line, waited for until nominal (at most the time given, at once where it cannot be read), the worst level of a stretch; heavy (2) and above make a failed speed check a known limit',
    JSON.stringify(parsed) === '[0,2,null,null]' && cooled.level === 0 && stillHot.level === 2 && unread.level === null && unread.waitedSec === 0
      && JSON.stringify(ins) === '[1,2,null,null]' && !heavy(1) && heavy(2) && heavy(3) && !heavy(null)
      && heatWords(2).includes('heavy') && heatWords(1) === '' && cooledWords(stillHot).startsWith('thermal pressure heavy') && (process.platform === 'darwin' ? here !== null : here === null),
    `parsed ${JSON.stringify(parsed)}; cooled to ${cooled.level}, still ${stillHot.level} after the limit, unread ${unread.level}; worst ${JSON.stringify(ins)}; here (${process.platform}) ${here}`);
}

{
  // The soak (§14.5 #24): a 20-minute meeting played in a loop, whose clock is 1.3 s later in its first two passes
  // (the page lost audio in the heat, then caught up). One alignment for the whole soak, taken from the majority of
  // the passes, puts the short replies of the first two on the other mic; aligned every 10 minutes, none.
  const bank = fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'meeting-ro.txt'), 'utf8').split('\n').map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && l.split(' ').length >= 5).slice(0, 50);
  const replies = ['Exact.', 'Sigur.', 'De acord.', 'Mulțumesc!'];
  const P = 1200;
  const utterances: any[] = [];
  bank.forEach((text, i) => {
    const start = 60 + i * 20; // the passes start 52.5 s into a 10-minute window: none straddles the step
    const end = start + Math.min(12, 0.4 * text.split(' ').length);
    const person = i % 2;
    utterances.push({ person, home: person, start, end, text, first: true, solo: false });
    utterances.push({ person: 1 - person, home: 1 - person, start: end - 2, end: end - 1, text: replies[i % 4], first: true, solo: false, short: true });
  });
  const m = { utterances };
  const OFF = 7.5;
  const length = 5 * P;
  const lines: any[] = [];
  for (let k = 0; k < 5; k++) {
    const shift = k < 2 ? 1.3 : 0;
    for (const u of utterances) {
      const lag = MICS[u.home].lag + k * P - OFF + shift;
      lines.push({ mic: u.home, start: u.start + lag - 0.3, end: u.end + lag + 0.2, text: u.text });
    }
  }
  const global = [0, 1].map((mic) => loopOffset(m, lines, mic, P)) as number[];
  const once = judge(loopTruth(m, global, length, P), lines, { groups: windows(length) });
  const perWindow = windowOffsets(m, lines, global, length, P);
  const followed = judge(loopTruthByWindow(m, global, perWindow, length, P), lines, { groups: windows(length) });
  const wrongIn = (j) => j.groups.map((g) => g.wrong);
  const off = (w) => (w.offsets[0] as number).toFixed(2);
  t.check('UNIT-LOOP-01', 'the soak aligned every 10 minutes: a clock 1.3 s later in the first two passes of the loop puts their short replies on the other mic with one alignment, none when each 10 minutes is aligned on its own; every utterance caught either way',
    once.all.wrong === 100 && wrongIn(once).slice(4).every((x) => x === 0) && followed.all.wrong === 0
      && followed.all.overlapped.caught === 250 && followed.all.overlapped.n === 250 && once.all.overlapped.caught === 250
      && perWindow.slice(0, 4).every((w) => Math.abs((w.offsets[0] as number) - (OFF - 1.3)) < 0.05) && perWindow.slice(4).every((w) => Math.abs((w.offsets[0] as number) - OFF) < 0.05),
    `one alignment (${global.map((x) => x.toFixed(2)).join(', ')} s): ${once.all.wrong} wrong (${wrongIn(once).join(', ')} per 10 min), ${once.all.overlapped.caught}/${once.all.overlapped.n} caught; every 10 minutes (${perWindow.map(off).join(', ')} s): ${followed.all.wrong} wrong, `
      + `${followed.all.overlapped.caught}/${followed.all.overlapped.n} caught`);
}

{
  // The soak's slowest lines over other speech (#103, STRESS-SOAK-03). In the first 10 minutes person 1 (mic 1) says
  // 20 sentences, each overlapped at its end by person 2's turn of two sentences 0.3 s apart. Mic 2's lines usually cut
  // that turn in two, and mic 1's line waits only for the first (3.8 s); once (sentence 8) the turn is one line and the
  // line waits for both (7.8 s). Once (sentence 20) mic 2 also had a sentence that got no text. Person 2's replies
  // nobody spoke over are solo and slower (9 s) but not listed. Mic 2's 39 lines over mic 1's sentences come at once
  // (0.8 s), so 59 lines: the p95 is the 4th-slowest. The next 10 minutes hold 60 lines over other speech, 0.1–6.0 s,
  // whose 4th-slowest sets it too; never fewer than 3 are listed.
  const items: any[] = [];
  const lines: any[] = [];
  const empty: any[] = [];
  const say = (person: number, start: number, end: number, text: string) => items.push({ person, home: person, start, end, text, at: [[start, end], [start, end]], orphan: false, solo: false });
  const heard = (mic: number, start: number, end: number, text: string, delay: number, solo: boolean) => lines.push({ mic, start, end, text, delay, arrival: (end + delay) * 1000, ms: 50, kind: 'ok', solo });
  for (let i = 0; i < 20; i++) {
    const t = 20 + 25 * i;
    say(0, t, t + 6, `prima propoziție numărul ${i + 1}`);
    say(1, t + 5, t + 9, `a doua persoană începe ${i + 1}`);
    say(1, t + 9.3, t + 13, `a doua persoană continuă ${i + 1}`);
    say(1, t + 18, t + 19, 'Exact.');
    const once = i === 7;
    heard(0, t, t + 6, `prima propoziție numărul ${i + 1}`, once ? 7.8 : 3.8 + 0.01 * i, false);
    if (once) heard(1, t + 5, t + 13, `a doua persoană începe ${i + 1} a doua persoană continuă ${i + 1}`, 0.8, false);
    else heard(1, t + 5, t + 9, `a doua persoană începe ${i + 1}`, 0.8, false), heard(1, t + 9.3, t + 13, `a doua persoană continuă ${i + 1}`, 0.8, false);
    heard(1, t + 18, t + 19, 'Exact.', 9, true);
    if (i === 19) empty.push({ mic: 1, start: t + 1, end: t + 2, text: '', delay: 1, arrival: (t + 3) * 1000, empty: true });
  }
  for (let i = 0; i < 60; i++) heard(i % 2, 610 + 9 * i, 614 + 9 * i, `în a doua parte ${i + 1}`, 0.1 * (i + 1), false);
  const groups = slowOverlapping(lines, [...lines, ...empty], items, windows(1200));
  const [a, b] = groups;
  const first = a.slow[0];
  const second = a.slow[1];
  const md = slowOverlappingMd(groups).join('\n');
  t.check('UNIT-LOOP-02', 'the soak\'s slowest lines over other speech: from the slowest down to the one that sets the p95 (at least 3), each with the other mic\'s lines it waited for and what was said there; a turn cut as one line shows its two sentences; solo lines are not listed',
    a.n === 59 && a.slow.length === 4 && a.slow[3].delay === a.p95 && first.delay === 7.8 && first.own?.start === 195
      && first.waited.length === 1 && first.waited[0].end === 208 && Math.abs(first.waited[0].before) < 1e-9 && first.said.length === 2
      && second.mic === 0 && Math.abs(second.delay - 3.99) < 1e-9 && second.waited.length === 2 && second.waited[0].empty === true && second.said.length === 1
      && a.slow.every((l) => !l.solo) && b.n === 60 && b.slow.length === 4 && b.slow[3].delay === b.p95
      && md.includes('**7.8 s** · mic 1') && md.includes('sentence with no line') && (md.match(/said by person 2/g) ?? []).length >= 4,
    `first 10 min: ${a.n} lines, ${a.slow.length} listed, p95 ${a.p95.toFixed(2)} s: ${a.slow.map((l) => `${l.delay.toFixed(2)} s (mic ${l.mic + 1}, over ${l.waited.length} line(s), ${l.said.length} sentence(s) said)`).join('; ')}; `
      + `next 10 min: ${b.n} lines, ${b.slow.length} listed (${b.slow.map((l) => l.delay.toFixed(1)).join(', ')}), p95 ${b.p95.toFixed(1)} s`);
}

{
  // STRESS-NET-01's buffered audio on a connection whose clock jumps (2026-12-22, `f4fce81`). The page was away 240 s,
  // and the connection it opened after holds those 240 s, then 420 s more, until a freeze that outlasts its 5-minute
  // backlog drops 48 s (D6): from 420 s on, the session clock goes on with audio 48 s later in the meeting. The loop is
  // UNIT-LOOP-01's meeting of 50 sentences (one every 20 s, each with a short reply), and the connection runs on to
  // 1,500 s, so most of its lines come after the jump. Aligned on all of them, each mic takes the clock after the jump
  // and the backlog is judged 48 s off; aligned on the lines before it, the backlog is caught whole.
  const bank = fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'meeting-ro.txt'), 'utf8').split('\n').map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && l.split(' ').length >= 5).slice(0, 50);
  const replies = ['Exact.', 'Sigur.', 'De acord.', 'Mulțumesc!'];
  const P = 1200;
  const utterances: any[] = [];
  bank.forEach((text, i) => {
    const start = 60 + i * 20;
    const end = start + Math.min(12, 0.4 * text.split(' ').length);
    const person = i % 2;
    utterances.push({ person, home: person, start, end, text, first: true, solo: false });
    utterances.push({ person: 1 - person, home: 1 - person, start: end - 2, end: end - 1, text: replies[i % 4], first: true, solo: false, short: true });
  });
  const m = { utterances };
  const OFF = 7.5; // the meeting's second at the connection's second 0
  const JUMP_AT = 420;
  const DROPPED = 48;
  const lines: any[] = [];
  for (let k = 0; k < 2; k++) {
    for (const u of utterances) {
      for (const shift of [0, DROPPED]) {
        const lag = MICS[u.home].lag + k * P - OFF - shift;
        const start = u.start + lag - 0.3;
        if (start < 0 || start >= 1500 || (shift === 0) !== (start < JUMP_AT)) continue;
        lines.push({ mic: u.home, start, end: u.end + lag + 0.2, text: u.text });
      }
    }
  }
  lines.sort((a, b) => a.start - b.start);
  const across = backlogCaught(m, lines, 240, P);
  const before = backlogCaught(m, lines, 240, P, JUMP_AT);
  const after = lines.filter((l) => l.start >= JUMP_AT).length;
  const off = (x) => x.offsets.map((o) => (o === null ? '—' : o.toFixed(2))).join(' / ');
  t.check('UNIT-LOOP-03', 'STRESS-NET-01\'s buffered audio on a connection whose clock later jumps 48 s (a freeze past the page\'s backlog): aligned on all its lines it is judged 48 s off; aligned on the lines before the jump it is caught whole',
    after > lines.length / 2 && across.offsets.every((o) => o !== null && Math.abs(o - (OFF + DROPPED)) < 0.5) && across.caught / across.n < 0.5
      && before.offsets.every((o) => o !== null && Math.abs(o - OFF) < 0.5) && before.n === 10 && before.caught === before.n,
    `${lines.length} lines, ${after} after the jump at ${JUMP_AT} s; aligned on all (${off(across)} s): ${across.caught}/${across.n} caught; on the lines before the jump (${off(before)} s): ${before.caught}/${before.n}`);
  // The soak's parts (#103): its window hidden at 90.6 min of a 120.9-minute soak. The last window on screen ends there
  // (it ran on to 100 min, so a line at 5537 s, hidden, was judged as on screen too); without hiding, the windows as before.
  const parts = soakParts(7254, { from: 5436, to: 7248 });
  const shown = parts.filter((g) => g.name !== 'hidden');
  const at = (sec: number) => parts.filter((g) => sec >= g.start && sec < g.end).map((g) => g.name);
  const plain = soakParts(7254);
  t.check('UNIT-LOOP-04', 'the soak\'s parts: the last 10-minute window on screen ends where the window was hidden, so no part of the hidden time is judged as on screen; without hiding, the 10-minute windows as before',
    shown.length === 10 && shown.at(-1)?.start === 5400 && shown.at(-1)?.end === 5436 && parts.at(-1)?.name === 'hidden'
      && parts.every((g, i) => i === 0 || g.start === parts[i - 1].end) && at(5537).join() === 'hidden' && at(5420).length === 1
      && JSON.stringify(plain) === JSON.stringify(windows(7254)),
    `${parts.map((g) => `${g.name} ${g.start}–${g.end} s`).join(', ')}; 5537 s in ${at(5537).join(', ')}`);
}

{
  // SOAK-03's lines over other speech (#103, §14.5 #32): 9 windows of about 40 such lines, R (0.9–1.6 s) and debate
  // (3.0–7.6 s) in turn; every debate window also has two lines that wait by design (13.4 and 10.4 s),
  // and one of them a third (11.5 s). That window's own p95, the 3rd-slowest of its 41, is over 10 s; over the whole
  // soak it is not. With every debate line 3 s later, the whole soak fails too.
  const spread = (n: number, from: number, to: number) => Array.from({ length: n }, (_, i) => from + ((to - from) * i) / (n - 1));
  const soak = (later: number) => Array.from({ length: 9 }, (_, w) => (w % 2 === 0 ? spread(40, 0.9, 1.6)
    : [...spread(38, 3 + later, 7.6 + later), 13.4, 10.4, ...(w === 3 ? [11.5] : [])]));
  const usual = overlapAcross(soak(0));
  const slower = overlapAcross(soak(3));
  t.check('UNIT-LOOP-05', 'SOAK-03 judges lines over other speech over the whole soak on screen: a window holding three of the lines that wait by design is over 10 s on its own but not over the soak; every such line 3 s later fails',
    usual.n === 361 && usual.perWindow[3] > 10 && usual.perWindow.filter((x) => x > 10).length === 1 && usual.p95 <= 10 && usual.max === 13.4 && slower.p95 > 10,
    `per window ${usual.perWindow.map((x) => x.toFixed(1)).join(', ')} s; over the soak p95 ${usual.p95.toFixed(2)} s of ${usual.n} lines, the slowest ${usual.max} s; 3 s later ${slower.p95.toFixed(2)} s`);
}

{
  // A meeting whose connection dropped at 30 s and at 60 s (#10, D2). The page got three lines; the .txt has five: the
  // line the first connection finished after its drop (two sentences from 21 s), and the second's, from 57 s. The same
  // words said again later on the page are not taken for the .txt line.
  const finals = [
    { mic: 0, start: 2.4, text: 'bună ziua tuturor' },
    { mic: 1, start: 31.2, text: 'mulțumesc pentru răbdare' },
    { mic: 0, start: 70.9, text: 'propun să amânăm decizia' },
  ];
  const txt = ['[00:02] Mic 1: bună ziua tuturor', '[00:21] Mic 1: propun să amânăm decizia avem nevoie de aprobare', '[00:31] Mic 2: mulțumesc pentru răbdare',
    '[00:57] Mic 2: termenele de livrare', '[01:10] Mic 1: propun să amânăm decizia', 'not a line'];
  const late = finishedAfterDrop(txt, finals, [60, 30]);
  const alone = finishedAfterDrop(['[1:00:05] contractul expiră'], [], [3605.4, 3630]); // 3605.4: before or after the line began?
  t.check('UNIT-DROP-01', 'the lines a connection finished after it dropped (D2) are found in the .txt: each line the page did not get, from its time to the drop after it; hour times, one mic; a drop within the line\'s second is taken as after it only from the next second',
    JSON.stringify(late) === JSON.stringify([{ mic: 0, start: 21, end: 30, text: 'propun să amânăm decizia avem nevoie de aprobare' }, { mic: 1, start: 57, end: 60, text: 'termenele de livrare' }])
      && JSON.stringify(alone) === JSON.stringify([{ mic: 0, start: 3605, end: 3630, text: 'contractul expiră' }]),
    `${JSON.stringify(late)}; ${JSON.stringify(alone)}`);
}

// ---------- a speaker's calibration (#78, phase 0: lib/calibrate.ts, npm run calibrate) ----------
// Recordings laid out like the read-aloud script: 10 s of quiet, read sentences with quiet between them, short replies.
// The voices are the fixture's (A's sentence, B's two, and A's "Bună ziua" as a short reply), over seeded white noise
// at −60 dBFS. The stand-in model is an oracle: each piece of speech says its words, spread evenly over it, and a line
// writes the words that lie wholly inside it (a line that starts late or ends early loses its edge words).
{
  const FRAME_S = 0.032;
  const whole = loadWav(FIXTURE);
  const clip = (a: number, b: number) => whole.slice(Math.round(a * SR), Math.round(b * SR));
  const VOICES = {
    A: { audio: clip(0, 6.2), text: 'Bună ziua dragi colegi, astăzi vorbim despre munții noștri.' },
    B1: { audio: clip(7.5, 12.4), text: 'Vremea este frumoasă la munte.' },
    B2: { audio: clip(13.4, 16), text: 'Cabana avea ferestre mari spre vale.' },
    HI: { audio: clip(0, 0.85), text: 'Bună ziua.', short: true },
  };
  const ROOM = { vadThreshold: 0.5, silenceMs: 700, minSpeechMs: 250 }; // the defaults (lib/config.ts)
  const whiteNoise = (n: number, dbfs: number, seed = 3) => {
    const out = new Float32Array(n);
    const a = 10 ** (dbfs / 20) * Math.sqrt(3); // uniform noise with this RMS
    for (let i = 0; i < n; i++) out[i] = a * (2 * ((seed = (seed * 16807) % 2147483647) / 2147483647) - 1);
    return out;
  };
  const frameDb = (x: Float32Array, f: number) => {
    let q = 0;
    for (let i = f * 512; i < (f + 1) * 512; i++) q += x[i] * x[i];
    return 10 * Math.log10(Math.max(q / 512, 1e-20));
  };
  // Where the speech of a piece is: its first to last frame within 40 dB of its loudest.
  const speechSpan = (x: Float32Array, t0: number) => {
    const n = Math.floor(x.length / 512);
    const levels = Array.from({ length: n }, (_, f) => frameDb(x, f));
    const peak = Math.max(...levels);
    const on = levels.map((v, f) => (v > peak - 40 ? f : -1)).filter((f) => f >= 0);
    return { start: t0 + on[0] * FRAME_S, end: t0 + ((on.at(-1) as number) + 1) * FRAME_S };
  };
  type Item = { audio: Float32Array; text: string; short?: boolean; pauseAt?: number };
  /** The recording, its marks and the truth: gainDb on every voice, a 0.9 s pause put into items with pauseAt (s). */
  function recordingOf(items: Item[], { gainDb = -22, gapSec = 2.5, noiseDb = -60, freeSec = 0 } = {}) {
    const parts: Float32Array[] = [silence(10)];
    const marks: Mark[] = [{ id: 'S', kind: 'silence', start: 0, end: 9.5 }];
    const truth: { start: number; end: number; words: string[] }[] = [];
    const speech: Float32Array[] = []; // the clean voice of every read item, for the level's truth
    let t = 10;
    const g = 10 ** (gainDb / 20);
    items.forEach((it, k) => {
      const w = it.text.split(' ');
      let audio = it.audio.map((v) => v * g);
      speech.push(audio);
      if (it.pauseAt) {
        const cut = Math.round(it.pauseAt * SR);
        const first = speechSpan(audio.subarray(0, cut), t);
        const n1 = Math.round((w.length * (first.end - first.start)) / (speechSpan(audio, t).end - speechSpan(audio, t).start));
        truth.push({ ...first, words: w.slice(0, n1) }, { ...speechSpan(audio.subarray(cut), t + it.pauseAt + 0.9), words: w.slice(n1) });
        audio = concat(audio.subarray(0, cut), silence(0.9), audio.subarray(cut));
      } else truth.push({ ...speechSpan(audio, t), words: w });
      const mark: Mark = { id: `R${k + 1}`, kind: 'read', start: t - gapSec / 2, end: t + audio.length / SR + gapSec / 2, text: it.text, lang: 'ro' };
      if (it.short) mark.short = true;
      marks.push(mark);
      parts.push(audio, silence(gapSec));
      t += audio.length / SR + gapSec;
    });
    if (freeSec) {
      const free: Float32Array[] = [];
      for (let s = 0; s < freeSec; s += (VOICES.A.audio.length / SR) + 1) free.push(VOICES.A.audio.map((v) => v * g), silence(1));
      parts.push(...free);
      marks.push({ id: 'F', kind: 'free', start: t - gapSec / 2, end: t + free.reduce((n, x) => n + x.length, 0) / SR });
    }
    const samples = concat(...parts);
    const noise = whiteNoise(samples.length, noiseDb);
    for (let i = 0; i < samples.length; i++) samples[i] += noise[i];
    return { samples, marks, truth, speech };
  }
  const oracle = (truth: { start: number; end: number; words: string[] }[]) => async ({ start, end }: { start: number; end: number }) =>
    truth.flatMap((p) => {
      const each = (p.end - p.start) / p.words.length;
      return p.words.filter((_, i) => p.start + i * each >= start - 0.02 && p.start + (i + 1) * each <= end + 0.02);
    }).join(' ');
  /** Flags from runs of speech in seconds; marks from [id, kind, start, end, text?]. */
  const flagsOf = (sec: number, runs: [number, number][]) => Uint8Array.from({ length: Math.floor(sec / FRAME_S) }, (_, f) => (runs.some(([a, b]) => f * FRAME_S >= a && f * FRAME_S < b) ? 1 : 0));
  const settingsText = (p: GridPoint) => `${p.vadThreshold}/${p.silenceMs}/${p.minSpeechMs}`;
  const counts = (p: GridPoint) => `missed ${p.missed} (${p.missedShort} short), cut ${p.cut}, merged ${p.merged}, false ${p.falseSegments}, WER ${p.wer === null ? '–' : (100 * p.wer).toFixed(1)}`;

  // UNIT-CAL-01: what a setting's lines did, counted against the marks (flags made by hand: no detector).
  {
    const marks: Mark[] = [
      { id: 'S', kind: 'silence', start: 0, end: 9.5 },
      { id: 'R1', kind: 'read', start: 9.5, end: 14, text: 'unu doi trei patru cinci șase' }, // a 0.9 s pause inside
      { id: 'R2', kind: 'read', start: 14, end: 16, text: 'Da.', short: true }, // 0.3 s of speech
      { id: 'R3', kind: 'read', start: 16, end: 18.5, text: 'șapte opt' }, // R3 and R4 0.6 s apart
      { id: 'R4', kind: 'read', start: 18.5, end: 21, text: 'nouă zece' },
      { id: 'F', kind: 'free', start: 21, end: 30 },
    ];
    const flags = flagsOf(30, [[4, 4.4], [10, 11], [11.9, 13], [14.8, 15.1], [17, 18.2], [18.8, 20], [22, 22.3], [23.2, 26], [26.8, 28]]);
    const at = (silenceMs: number, minSpeechMs: number) => score(replay(flags, { vadThreshold: 0.5, silenceMs, minSpeechMs }), marks, { vadThreshold: 0.5, silenceMs, minSpeechMs });
    const room = at(700, 250);
    const long = at(1000, 250);
    const short = at(500, 250);
    const strict = at(1000, 350);
    const per = linesPerMark(room.lines, marks);
    t.check('UNIT-CAL-01', 'a setting\'s lines counted against the marks: a 0.9 s pause cuts a sentence at 0.7 s and not at 1.0 s; sentences 0.6 s apart merge at 0.7 s and not at 0.5 s; a 0.3 s reply is missed with a shortest speech of 0.35 s; a sound in the silence is a false line; free-talk lines under 1 s counted',
      room.cut === 1 && room.merged === 1 && room.missed === 0 && room.falseSegments === 1 && long.cut === 0 && long.merged === 1 && short.cut === 1 && short.merged === 0
        && strict.missed === 1 && strict.missedShort === 1 && short.freeLines === 3 && short.freeUnder1s === 1 && [...per.values()].join() === '2,1,1,0',
      `0.7 s: ${counts(room)}, lines per mark ${[...per].map(([id, n]) => `${id} ${n}`).join(' ')}; 1.0 s: ${counts(long)}; 0.5 s: ${counts(short)}, free talk ${short.freeUnder1s} of ${short.freeLines} under 1 s; 1.0 s and 0.35 s: ${counts(strict)}`);
  }

  // UNIT-CAL-02: the choice, on settings made by hand.
  {
    const point = (vadThreshold: number, silenceMs: number, minSpeechMs: number, more: Partial<GridPoint> = {}): GridPoint =>
      ({ vadThreshold, silenceMs, minSpeechMs, cut: 0, merged: 0, missed: 0, missedShort: 0, falseSegments: 0, freeLines: 0, freeUnder1s: 0, wer: 0.1, lines: [], ...more });
    const room = point(0.5, 700, 250, { cut: 2 });
    const tied = choose(room, [point(0.4, 1100, 250), point(0.6, 900, 250), point(0.6, 1100, 250)], 0, rank(ROOM, () => 1000));
    const flat = point(0.5, 700, 250);
    const small = choose(flat, [point(0.5, 700, 150, { wer: 0.096 })], 0);
    const enough = choose(flat, [point(0.5, 700, 150, { wer: 0.095 })], 0);
    const unfit = choose(flat, [point(0.3, 700, 250, { wer: 0, missed: 1, missedShort: 1 }), point(0.3, 900, 250, { wer: 0, falseSegments: 1 })], 0);
    const counted = choose(point(0.5, 700, 250, { missed: 1, wer: null }), [point(0.3, 700, 250, { wer: null }), point(0.35, 700, 250, { wer: null })], 0);
    const fewer = fewerChanges({ vadThreshold: 0.6, silenceMs: 1100, minSpeechMs: 150 }, ROOM);
    t.check('UNIT-CAL-02', 'the choice: equal settings go to the higher threshold, then a pause at least this person\'s pauses plus 100 ms, then the shorter pause; 0.4 WER points is too little to differ from the room, 0.5 is enough; a setting that misses a short reply or adds a false line is never picked; without a model the counts decide; changes put back to the room\'s fewest first',
      tied.differs && settingsText(tied.pick) === '0.6/1100/250' && !small.differs && settingsText(small.pick) === '0.5/700/250' && enough.differs && settingsText(enough.pick) === '0.5/700/150'
        && !unfit.differs && counted.differs && settingsText(counted.pick) === '0.35/700/250'
        && fewer.length === 6 && fewer.slice(0, 3).every((s) => [s.vadThreshold !== 0.5, s.silenceMs !== 700, s.minSpeechMs !== 250].filter(Boolean).length === 1),
      `tie → ${settingsText(tied.pick)}; −0.4 points → ${small.differs ? 'differs' : 'room'}; −0.5 → ${settingsText(enough.pick)}; unfit → ${settingsText(unfit.pick)}; counts → ${settingsText(counted.pick)}; fewer changes ${fewer.map((s) => `${s.vadThreshold}/${s.silenceMs}/${s.minSpeechMs}`).join(' ')}`);
  }

  // UNIT-CAL-09 to -11: the choice on a whole grid made by hand (decide(): the shortlist, the WER, the choice, then the
  // fewest changes from the room's); the WER of each setting comes from a table, as a model would give it.
  const point = (vadThreshold: number, silenceMs: number, minSpeechMs: number, more: Partial<GridPoint> = {}): GridPoint =>
    ({ vadThreshold, silenceMs, minSpeechMs, cut: 0, merged: 0, missed: 0, missedShort: 0, falseSegments: 0, freeLines: 0, freeUnder1s: 0, wer: null, lines: [], ...more });
  const decideOn = (room: GridPoint, others: GridPoint[], wers: Record<string, number> = {}) => {
    const all = [room, ...others];
    const transcribed: string[] = [];
    return decide(room, all, {
      byRank: rank(ROOM),
      scoreWer: async (p) => {
        if (p.wer === null && settingsText(p) in wers) {
          p.wer = wers[settingsText(p)];
          transcribed.push(settingsText(p));
        }
      },
      variant: (s) => all.find((p) => settingsText(p) === settingsText(s as GridPoint)) ?? point(s.vadThreshold, s.silenceMs, s.minSpeechMs, { missed: 9 }),
    }).then((d) => ({ ...d, transcribed }));
  };

  // UNIT-CAL-09 (review of #79, finding 1): a short reply heard only where the detector also invents a line does not
  // shut out the settings that miss it as the room does.
  {
    const room = point(0.5, 700, 250, { cut: 2, missed: 1, missedShort: 1 });
    const noisy = point(0.3, 1000, 250, { falseSegments: 1 }); // hears the soft "Da." and a sound in the silence
    const longer = point(0.5, 1000, 250, { missed: 1, missedShort: 1 }); // no cut; misses the reply like the room
    const lone = await decideOn(room, [noisy, longer]);
    const clean = point(0.35, 1000, 250); // hears the reply without a false line: the bar is then none missed
    const both = await decideOn(room, [noisy, longer, clean]);
    t.check('UNIT-CAL-09', 'the bar for short replies comes from settings within the room\'s limits: a reply heard only at 0.30, where a false line comes too, leaves the room\'s count (1) as the bar, so 0.5/1000/250, which removes two cut sentences, is picked; with a setting that hears it without a false line, that one is picked',
      fewestShortMissedOf([room, noisy, longer], room) === 1 && lone.differs && settingsText(lone.pick) === '0.5/1000/250' && lone.shortlist.length === 1
        && fewestShortMissedOf([room, noisy, longer, clean], room) === 0 && both.differs && settingsText(both.pick) === '0.35/1000/250',
      `false line at 0.30: bar ${lone.fewestShortMissed}, shortlist ${lone.shortlist.map(settingsText).join(' ') || 'none'}, pick ${settingsText(lone.pick)}; with a clean 0.35: bar ${both.fewestShortMissed}, pick ${settingsText(both.pick)}`);
  }

  // UNIT-CAL-10 (finding 2): a saved sentence is not outranked by a WER difference under 0.5 points.
  {
    const room = point(0.5, 700, 250, { cut: 1, wer: 0.060 }); // the model wrote both halves of the cut sentence right
    const saved = choose(room, [point(0.5, 1000, 250, { wer: 0.061 })], 0); // no cut; one edge word differs
    const worse = choose(room, [point(0.5, 1000, 250, { wer: 0.068 })], 0); // no cut, but 0.8 points worse
    const tie = choose(room, [point(0.45, 1000, 250, { wer: 0.050 }), point(0.5, 1000, 250, { wer: 0.053 })], 0);
    const clear = choose(room, [point(0.45, 1000, 250, { wer: 0.040 }), point(0.5, 1000, 250, { wer: 0.053 })], 0);
    t.check('UNIT-CAL-10', 'the choice among settings worth changing to: one that removes the room\'s cut sentence wins at 0.1 WER points above the room\'s; at 0.8 points above, the room\'s are kept and it is named as the closest; WERs within 0.5 points of the lowest tie and go by rank (the higher threshold), a lower WER by more wins',
      saved.differs && settingsText(saved.pick) === '0.5/1000/250' && saved.savedSentences === 1 && !worse.differs && settingsText(worse.pick) === '0.5/700/250' && settingsText(worse.best) === '0.5/1000/250'
        && settingsText(tie.pick) === '0.5/1000/250' && settingsText(clear.pick) === '0.45/1000/250',
      `+0.1 points, a sentence saved → ${settingsText(saved.pick)}; +0.8 points → ${worse.differs ? settingsText(worse.pick) : 'room'} (closest ${settingsText(worse.best)}); 5.0 vs 5.3 % → ${settingsText(tie.pick)}; 4.0 vs 5.3 % → ${settingsText(clear.pick)}`);
  }

  // UNIT-CAL-11 (finding 3): the recommendation puts a setting back to the room's when that costs under 0.5 points.
  {
    const room = point(0.5, 700, 250, { cut: 1 });
    const grid = () => [point(0.45, 1000, 250), point(0.5, 900, 250), point(0.5, 1000, 250)]; // 0.5/900 ranks first at 0.5
    const near = await decideOn(room, grid(), { '0.5/700/250': 0.060, '0.45/1000/250': 0.058, '0.5/900/250': 0.070, '0.5/1000/250': 0.059 });
    const far = await decideOn(point(0.5, 700, 250, { cut: 1 }), grid(), { '0.5/700/250': 0.060, '0.45/1000/250': 0.050, '0.5/900/250': 0.070, '0.5/1000/250': 0.056 });
    t.check('UNIT-CAL-11', 'fewest changes from the room\'s: best 0.45/1000/250 at 5.8 %, the room\'s threshold with the same pause at 5.9 % (0.1 points more) is recommended instead, transcribed for the purpose; at 0.6 points more the threshold stays changed',
      near.differs && settingsText(near.best) === '0.45/1000/250' && settingsText(near.pick) === '0.5/1000/250' && near.transcribed.includes('0.5/1000/250') && near.shortlist.some((p) => settingsText(p) === '0.5/1000/250')
        && far.differs && settingsText(far.pick) === '0.45/1000/250',
      `0.1 points: best ${settingsText(near.best)}, pick ${settingsText(near.pick)}, transcribed ${near.transcribed.join(' ')}; 0.6 points: pick ${settingsText(far.pick)}`);
  }

  /**
   * The read-aloud script as speech-like bursts as long as each item's words need, 2.5 to 3.5 s apart, then 8 × 4 s of
   * free talk: `skip` leaves out one sentence (by index), `freePause` puts a 2 s pause after the free talk's second burst.
   */
  const burstScript = ({ skip = -1, freePause = false } = {}) => {
    const burst = (sec: number) => Float32Array.from({ length: Math.round(sec * SR) }, (_, i) => ((i % 5600) < 4000 ? 0.05 : 0) * Math.sin(i / 6));
    const parts: Float32Array[] = [silence(10)];
    const placed: { id: string; start: number; end: number }[] = [];
    let at = 10;
    calibrationScript().filter((i) => i.kind === 'read').forEach((item, k) => {
      if (k === skip) return;
      const sec = Math.max(0.5, item.text.split(' ').length / 2.6);
      const gap = 2.5 + (k % 3) * 0.5;
      placed.push({ id: item.id, start: at, end: at + sec });
      parts.push(burst(sec), silence(gap));
      at += sec + gap;
    });
    parts.push(silence(2.5));
    for (let k = 0; k < 8; k++) parts.push(burst(4), silence(freePause && k === 1 ? 2 : 0.5));
    const samples = concat(...parts);
    const noise = whiteNoise(samples.length, -60);
    for (let i = 0; i < samples.length; i++) samples[i] += noise[i];
    return { samples, placed };
  };

  // UNIT-CAL-06: the script found in a recording made without the page (no detector): speech-like bursts as long as
  // each item's words need, 2.5 to 3.5 s apart, then the free talk.
  {
    const script = calibrationScript();
    const burst = (sec: number) => Float32Array.from({ length: Math.round(sec * SR) }, (_, i) => ((i % 5600) < 4000 ? 0.05 : 0) * Math.sin(i / 6));
    const parts: Float32Array[] = [silence(10)];
    const placed: { id: string; start: number; end: number }[] = [];
    let at = 10;
    const read = script.filter((i) => i.kind === 'read');
    read.forEach((item, k) => {
      const sec = Math.max(0.5, item.text.split(' ').length / 2.6);
      placed.push({ id: item.id, start: at, end: at + sec });
      parts.push(burst(sec), silence(2.5 + (k % 3) * 0.5));
      at += sec + 2.5 + (k % 3) * 0.5;
    });
    parts.push(silence(2.5));
    for (let k = 0; k < 8; k++) parts.push(burst(4), silence(0.5));
    const samples = concat(...parts);
    const noise = whiteNoise(samples.length, -60);
    for (let i = 0; i < samples.length; i++) samples[i] += noise[i];
    const found = autoMarks(samples, script);
    const near = placed.every((p) => {
      const m = found.marks.find((x) => x.id === p.id);
      return m && m.start <= p.start && m.start >= p.start - 1.05 && m.end >= p.end && m.end <= p.end + 1.05;
    });
    const shape = (ms: Mark[]) => JSON.stringify(ms.map((m) => [m.id, m.kind, m.start, m.end, m.text ?? null, m.lang ?? null, m.short ?? false]));
    const back = parseMarks(toLabels(found.marks), calibrationScript({ mixed: true }));
    const json = parseMarks(JSON.stringify(found.marks), calibrationScript({ mixed: true }));
    let missing = '';
    try {
      const skipped = concat(...parts.slice(0, 13), ...parts.slice(15)); // R7 and its quiet left out
      autoMarks(skipped, script);
    } catch (err) {
      missing = (err as Error).message;
    }
    let unknown = '';
    try {
      parseMarks('1\t2\tR99\n', script);
    } catch (err) {
      unknown = (err as Error).message;
    }
    t.check('UNIT-CAL-06', 'the script found by level in a recording made without the page: the silence, all 20 sentences (each mark holds its speech and starts at most 1 s before it) and the free talk, nothing suspicious; Audacity labels and JSON give the same marks back; a skipped sentence is refused with what was found; an unknown item in a marks file is refused',
      found.marks.length === 22 && found.marks[0].kind === 'silence' && (found.marks.at(-1) as Mark).kind === 'free' && near && !found.suspicious.length
        && shape(back) === shape(found.marks) && shape(json) === shape(found.marks) && /needs 20 sentences/.test(missing) && /Unknown item "R99"/.test(unknown),
      `${found.marks.length} marks, items told apart by ${found.gapSec.toFixed(1)} s, noise ${found.noiseDb.toFixed(1)} dBFS, suspicious ${found.suspicious.join(', ') || 'none'}; skipped: ${missing}`);
  }

  // UNIT-CAL-12 (review of #79, finding 4): a skipped sentence is found even when a pause in the free talk makes up
  // the count, and a calibration whose marks put sentences on the wrong audio says so.
  {
    const script = calibrationScript();
    const r7 = burstScript({ skip: 6, freePause: true });
    const found7 = autoMarks(r7.samples, script);
    const r8 = r7.placed.find((p) => p.id === 'R8') as { start: number; end: number };
    const mark8 = found7.marks.find((m) => m.id === 'R8');
    const found19 = autoMarks(burstScript({ skip: 18, freePause: true }).samples, script);
    const paused = autoMarks(burstScript({ freePause: true }).samples, script);
    // Marks shifted by a skipped sentence (R4 to R6 carry the next sentence's text), with a stand-in detector and model
    // that writes what was said.
    const said = ['Vânzările au crescut în martie', 'Clientul ne-a cerut o ofertă', 'Ședința de luni se mută', 'Bugetul pe anul viitor e gata',
      'Echipa de suport are nevoie de oameni', 'Raportul final vine vineri', 'Mulțumesc tuturor pentru azi'];
    const tone = (sec: number) => Float32Array.from({ length: Math.round(sec * SR) }, (_, i) => 0.05 * Math.sin(i / 6));
    const parts: Float32Array[] = [silence(10)];
    const marks: Mark[] = [{ id: 'S', kind: 'silence', start: 0, end: 9.5 }];
    for (let k = 0; k < 6; k++) {
      marks.push({ id: `R${k + 1}`, kind: 'read', start: 9 + 5 * k, end: 9 + 5 * k + 5, text: said[k < 3 ? k : k + 1], lang: 'ro' });
      parts.push(tone(3), silence(2));
    }
    const stand: Detector = { name: 'silero', onsetFrames: 1, isSpeech: (_, level) => level > 0.01 };
    const writes: Transcribe = async ({ start, end }) => said[Math.round(((start + end) / 2 - 11.5) / 5)] ?? '';
    const shifted = await calibrate(concat(...parts), marks, { defaults: ROOM, detector: () => stand, transcribe: writes, model: 'stand-in' });
    const farNote = shifted.notes.find((n) => /far from the script/.test(n)) ?? '';
    t.check('UNIT-CAL-12', 'a sentence skipped (R7) while a 2 s pause in the free talk makes up the count is found: R7 named as skipped, no mark for it, R8 marked on its own audio; one skipped near the end (R19) is caught where the free talk starts after less quiet than between the sentences; a pause in the free talk alone is fine; marks that carry the next sentence\'s text are named in the report',
      found7.suspicious.includes('R7') && found7.problems.some((p) => /R7 looks skipped/.test(p)) && !found7.marks.some((m) => m.id === 'R7')
        && Boolean(mark8 && mark8.start <= r8.start && mark8.start >= r8.start - 1.05 && mark8.end >= r8.end)
        && found19.suspicious.length > 0 && found19.problems.some((p) => /free talk seems to start/.test(p)) && !paused.suspicious.length
        && /^R4, R5, R6: /.test(farNote),
      `skip R7: ${found7.problems.join(' / ')}; skip R19: ${found19.problems.join(' / ')}; free-talk pause alone: ${paused.suspicious.join(', ') || 'nothing'}; shifted marks: ${farNote.split(':')[0] || 'no note'}`);
  }

  // UNIT-CAL-07: the language part, with a stand-in model that writes each sentence right only when told its language
  // (a stand-in detector: no Silero needed).
  {
    const burst = (sec: number) => Float32Array.from({ length: Math.round(sec * SR) }, (_, i) => ((i % 5600) < 4000 ? 0.05 : 0) * Math.sin(i / 6));
    const items: [kind: Mark['kind'], text: string, lang: 'ro' | 'en'][] = [
      ['read', 'Vânzările au crescut cu doisprezece la sută', 'ro'], ['read', 'Clientul din Timișoara ne-a cerut o ofertă nouă', 'ro'],
      ['mixed', 'Am făcut deploy pe staging aseară', 'ro'], ['mixed', 'Pune task-ul în backlog pentru sprintul următor', 'ro'],
      ['english', 'Please send me the final version of the report', 'en'], ['english', 'We need two more people on the support team', 'en'],
    ];
    const parts: Float32Array[] = [silence(10)];
    const marks: Mark[] = [{ id: 'S', kind: 'silence', start: 0, end: 9.5 }];
    let at = 10;
    items.forEach(([kind, text, lang], k) => {
      marks.push({ id: `${kind[0].toUpperCase()}${k + 1}`, kind, start: at - 1, end: at + 3 + 1, text, lang });
      parts.push(burst(3), silence(2));
      at += 5;
    });
    const samples = concat(...parts);
    const stand: Detector = { name: 'silero', onsetFrames: 1, isSpeech: (_, level) => level > 0.01 };
    const garble = (text: string) => text.split(' ').map((w, i) => (i % 2 ? 'xx' : w)).join(' ');
    const told = (englishRightAnyway: boolean): Transcribe => async ({ start, end }, language) => {
      const m = marks.find((x) => x.text && x.start <= start + 0.5 && x.end >= end - 0.5) as Mark;
      return language === m.lang || (englishRightAnyway && m.kind === 'english') ? m.text as string : garble(m.text as string);
    };
    const mixed = await calibrate(samples, marks, { defaults: ROOM, detector: () => stand, transcribe: told(false), model: 'stand-in' });
    const fine = await calibrate(samples, marks, { defaults: ROOM, detector: () => stand, transcribe: told(true), model: 'stand-in' });
    const l = mixed.language as LanguageReport;
    const f = fine.language as LanguageReport;
    t.check('UNIT-CAL-07', 'the language part: English sentences that come out right only told English point to Auto (#73), Romanian kept until then; English that comes out right told Romanian keeps Romanian; each part scored told each language',
      l?.pick === 'auto' && (l.byPart.english?.en ?? 1) === 0 && (l.byPart.english?.ro ?? 0) > 0.3 && (l.byPart.read?.ro ?? 1) === 0 && l.bestPerSentence === 0 && f?.pick === 'ro'
        && mixed.notes.some((n) => /Language: Auto/.test(n)),
      `mixed speaker: ${l?.pick}, ${JSON.stringify(l?.byPart)}; English fine told Romanian: ${f?.pick}`);

    // UNIT-CAL-13 (finding 5): a model that is not told the language gets no language part, and is never told English.
    const asked: string[] = [];
    const fixedModel: Transcribe = async (clip, language) => {
      asked.push(language);
      return told(false)(clip, 'ro');
    };
    const fixedEvents: { stage: string; done: number; total: number }[] = []; // read by UNIT-CAL-21
    const fixed = await calibrate(samples, marks, { defaults: ROOM, detector: () => stand, transcribe: fixedModel, model: 'nemotron-unified-0.6b', languageHint: false, onProgress: (stage, done, total) => fixedEvents.push({ stage, done, total }) });
    const by = (id: string, languages?: string[]) => toldLanguage(findModel(id) as Model, languages);
    const told_ = { nemo: by('nemotron-unified-0.6b'), sherpa: by('parakeet-redux'), whisper: by('whisper-large-v3'), apple: by('apple-dictation'), cloud: by('elevenlabs-scribe-v2'),
      canary: by('canary-1b-v2', ['en', 'de', 'ro']), parakeet: by('parakeet-tdt-0.6b-v3', []) };
    t.check('UNIT-CAL-13', 'the language part only for a model told the language: with languageHint false the mixed and English sentences are transcribed told Romanian alone, the report has no Told English column and says why; whisper.cpp, Apple, ElevenLabs and a transcribe.cpp model that lists Romanian and English are told it; python-nemo, sherpa-onnx and Parakeet are not',
      fixed.language === null && asked.length > 0 && !asked.includes('en') && fixed.notes.some((n) => /^Language: not compared\. nemotron-unified-0\.6b is not told a language/.test(n))
        && !/Told English/.test(renderCalibration(fixed, { name: 'x.wav' }))
        && !told_.nemo && !told_.sherpa && told_.whisper && told_.apple && told_.cloud && told_.canary && !told_.parakeet,
      `told: ${asked.length} clips, ${[...new Set(asked)].join(', ')}; told the language: ${Object.entries(told_).map(([k, v]) => `${k} ${v ? 'yes' : 'no'}`).join(', ')}`);

    // UNIT-CAL-21 (review of #98, finding 3): what the app asks for (no language part, allSentences false) sends the model
    // the lines over the read sentences alone, says their number before the first goes and keeps to it; the report's
    // default still writes out the mixed and English sentences at the pick.
    const kindOf = ({ start, end }: { start: number; end: number }) => (marks.find((x) => x.text && x.start <= start + 0.5 && x.end >= end - 0.5) as Mark).kind;
    const sentKinds: string[] = [];
    const appEvents: { stage: string; done: number; total: number }[] = [];
    const appRun = await calibrate(samples, marks, {
      defaults: ROOM, detector: () => stand, model: 'stand-in', languageHint: false, allSentences: false,
      transcribe: async (clip, language) => {
        sentKinds.push(kindOf(clip));
        return told(false)(clip, language);
      },
      onProgress: (stage, done, total) => appEvents.push({ stage, done, total }),
    });
    const appWords = appEvents.filter((e) => e.stage === 'transcribe');
    const readIds = marks.filter((m) => m.kind === 'read').map((m) => m.id).join();
    // The default's lines beyond the plan (the pick's mixed and English sentences, known only once the pick is): the
    // total grows by them before the first goes, so each line is counted against a total that holds it (before #98's
    // review the total was raised to the count as each went: 3 of 3, 4 of 4…).
    const defWords = fixedEvents.filter((e) => e.stage === 'transcribe');
    const defTotals = [...new Set(defWords.map((e) => e.total))];
    const grew = defWords.findIndex((e, i) => i > 0 && e.total > defWords[i - 1].total);
    t.check('UNIT-CAL-21', 'the app\'s analysis (allSentences false, no language part): only lines over read sentences reach the model, the said text holds the read sentences alone, the progress total is said before the first line and is where it ends, and the WER and pick are those of the report\'s default; the default (allSentences left out) writes out the mixed and English sentences too, their lines announced before they go (the total grows once, by all of them, before the first; each line counted against a total that holds it)',
      sentKinds.length > 0 && sentKinds.every((k) => k === 'read') && Object.keys(appRun.said ?? {}).join() === readIds
        && appWords.length >= 2 && appWords[0].done === 0 && appWords.every((e) => e.total === appWords[0].total) && appWords.at(-1)?.done === appWords[0].total && !appEvents.some((e) => e.stage === 'language')
        && appRun.pick.wer === fixed.pick.wer && settingsText(appRun.pick) === settingsText(fixed.pick)
        && ['M3', 'M4', 'E5', 'E6'].every((id) => Object.keys(fixed.said ?? {}).includes(id))
        && defTotals.length === 2 && grew > 0 && defWords[grew].done === defWords[grew - 1].done && defWords.every((e) => e.done <= e.total) && defWords.at(-1)?.done === defTotals[1],
      `app: ${sentKinds.length} lines sent (${[...new Set(sentKinds)].join(', ')}), said ${Object.keys(appRun.said ?? {}).join(',')}, progress ${appWords.map((e) => `${e.done}/${e.total}`).join(' ')}, WER ${appRun.pick.wer} against ${fixed.pick.wer}; default said ${Object.keys(fixed.said ?? {}).join(',')}, progress ${defWords.map((e) => `${e.done}/${e.total}`).join(' ')}`);
  }

  if (!silero) {
    for (const id of ['UNIT-CAL-03', 'UNIT-CAL-04', 'UNIT-CAL-05', 'UNIT-CAL-08', 'UNIT-CAL-14', 'UNIT-CAL-16', 'UNIT-CAL-17', 'UNIT-CAL-18', 'UNIT-CAL-19']) t.skip(id, 'calibration with Silero', `no ${config.vad.sileroModel} (npm run setup)`);
  } else {
    const pool = new VadPool({ collect: () => {} });
    const detector = (threshold: number) => new SileroDetector({ model: config.vad.sileroModel, threshold, pool });
    const run = (r: ReturnType<typeof recordingOf>) => calibrate(r.samples, r.marks, { defaults: ROOM, detector, transcribe: oracle(r.truth), model: 'oracle' });
    const { A, B1, B2, HI } = VOICES;

    // UNIT-CAL-03: someone who pauses 0.9 s inside a sentence, on a close mic (speech about −24 dBFS; much softer, Silero
    // hears less of a pause: its own hangover fills part of it).
    const paused = await run(recordingOf([{ ...A, pauseAt: 2.27 }, B1, HI, B2, { ...A, pauseAt: 2.27 }, B1], { gainDb: -10 }));
    t.check('UNIT-CAL-03', 'a person who pauses 0.9 s inside a sentence (twice): the room\'s 0.7 s cuts such a sentence, the pick\'s pause is 1.0 s or more and cuts none; the threshold and shortest speech stay the room\'s; the pauses measured near 0.9 s; what the model wrote with the pick kept for the report',
      paused.differs && paused.defaults.cut >= 1 && paused.pick.cut === 0 && paused.pick.silenceMs >= 1000 && paused.pick.vadThreshold === ROOM.vadThreshold && paused.pick.minSpeechMs === ROOM.minSpeechMs
        && paused.pauseP95Ms >= 800 && paused.pauseP95Ms <= 1100 && paused.said?.R2 === B1.text && Object.keys(paused.said ?? {}).length === 6,
      `room: ${counts(paused.defaults)}; pick ${settingsText(paused.pick)}: ${counts(paused.pick)}; pauses 95 % under ${paused.pauseP95Ms} ms`);

    // UNIT-CAL-04 and -05: the same voice at a normal level and 20 dB softer.
    const items = [HI, A, B1, HI, B2, A, B1];
    const normalRec = recordingOf(items, { gainDb: -22, freeSec: 15 });
    const normal = await run(normalRec);
    const softRec = recordingOf(items, { gainDb: -42 });
    const soft = await run(softRec);
    t.check('UNIT-CAL-04', 'a speaker 20 dB softer gets a lower threshold, which brings their WER down by 5 points or more; the same voice at a normal level keeps the room\'s settings',
      soft.differs && soft.pick.vadThreshold < ROOM.vadThreshold && (soft.defaults.wer as number) - (soft.pick.wer as number) >= 0.05 && !normal.differs && settingsText(normal.pick) === '0.5/700/250',
      `soft: room ${counts(soft.defaults)}, pick ${settingsText(soft.pick)} ${counts(soft.pick)}; normal: ${normal.differs ? `pick ${settingsText(normal.pick)}` : 'room'}, ${counts(normal.defaults)}`);

    const voiced: number[] = [];
    for (const x of normalRec.speech) {
      const levels = Array.from({ length: Math.floor(x.length / 512) }, (_, f) => frameDb(x, f));
      const peak = Math.max(...levels);
      voiced.push(...levels.filter((v) => v > peak - 30));
    }
    const speechTruth = percentile(voiced, 50);
    const quietPoints = normal.grid.filter((p) => p.vadThreshold >= ROOM.vadThreshold);
    t.check('UNIT-CAL-05', 'levels and silence: the mic\'s noise within 1 dB of the −60 dBFS put in, the speech level within 4 dB of the voice\'s (the detector\'s speech frames include the quieter ends of words); 10 s of quiet give no false line at the room\'s threshold or above, nor for the pick; the free talk\'s lines counted',
      Math.abs(normal.levels.noiseDb + 60) <= 1 && Math.abs(normal.levels.speechDb - speechTruth) <= 4 && quietPoints.every((p) => p.falseSegments === 0) && normal.pick.falseSegments === 0
        && normal.pick.freeLines >= 2 && soft.notes.some((n) => /dB above this mic's noise/.test(n)),
      `noise ${normal.levels.noiseDb.toFixed(1)} dBFS, speech ${normal.levels.speechDb.toFixed(1)} dBFS (voice ${speechTruth.toFixed(1)}); false lines at ≥ 0.5: ${Math.max(...quietPoints.map((p) => p.falseSegments))}; free talk ${normal.pick.freeLines} lines; soft: ${soft.levels.speechAboveNoiseDb.toFixed(1)} dB above noise`);

    // UNIT-CAL-16: the progress the app's waiting screen shows, and the event loop let run between steps.
    {
      const events: { stage: string; done: number; total: number }[] = [];
      let ticks = 0;
      let spinning = true;
      let lastTick = performance.now();
      let held = 0; // the longest the event loop went without a turn: how long a page would wait on the server
      const spin = () => {
        if (!spinning) return;
        ticks++;
        held = Math.max(held, performance.now() - lastTick);
        lastTick = performance.now();
        setImmediate(spin);
      };
      spin();
      await calibrate(normalRec.samples, normalRec.marks, { defaults: ROOM, detector, transcribe: oracle(normalRec.truth), model: 'oracle', onProgress: (stage, done, total) => events.push({ stage, done, total }) });
      spinning = false;
      // A voice that gets settings of its own (the soft one): the same bar. Were a setting tried beyond the plan (fewer
      // changes from the room's than the best), its lines would be announced before they go; none of these voices needs one.
      const softEvents: { done: number; total: number }[] = [];
      const softRun = await calibrate(softRec.samples, softRec.marks, { defaults: ROOM, detector, transcribe: oracle(softRec.truth), model: 'oracle', onProgress: (stage, done, total) => stage === 'transcribe' && softEvents.push({ done, total }) });
      const fullThenMore = softEvents.some((e, i) => e.done === e.total && softEvents.slice(i + 1).some((later) => later.done > e.done));
      const of = (stage: string) => events.filter((e) => e.stage === stage);
      const order = [...new Set(events.map((e) => e.stage))].join(' ');
      const [det, rep_, tr] = [of('detect'), of('replay'), of('transcribe')];
      const rising = (xs: { done: number }[]) => xs.every((e, i) => i === 0 || e.done > xs[i - 1].done);
      t.check('UNIT-CAL-16', 'progress: the detector runs (0 to 9 of 9), the replays (every 33, to 297 of 297), then each line sent to the model (1 by 1, ending at its total, which was announced before the first line and never changed), in that order and only rising; a voice that gets settings of its own (the soft one) the same: never full while lines remain, ending at its total; no language step without mixed or English sentences; the event loop runs between the steps (as many turns as steps or more) and within each detector run, never held for 250 ms (before, a whole run held it, 0.6 to 1 s in the cloud container, and pages waited 3 to 4 s)',
        order === 'detect replay transcribe' && det.length === 10 && det.every((e, i) => e.done === i && e.total === 9) && rep_.length === 10 && rep_.at(-1)?.done === 297 && rep_.every((e) => e.total === 297 && e.done % 33 === 0)
          && tr.length >= 2 && tr[0].done === 0 && tr[0].total > 0 && rising(tr) && tr.every((e) => e.total === tr[0].total) && tr.at(-1)?.done === tr[0].total && tr.slice(1).every((e, i) => e.done === i + 1) && ticks >= det.length + rep_.length + tr.length - 3 && held < 250
          && softRun.differs && softEvents.length > 1 && softEvents.every((e, i) => e.done <= e.total && (i === 0 || e.total >= softEvents[i - 1].total)) && !fullThenMore && softEvents.at(-1)?.done === softEvents.at(-1)?.total,
        `${order}; detect ${det.map((e) => e.done).join(',')}/${det[0]?.total}; replay ${rep_.map((e) => e.done).join(',')}; transcribe ${tr.length} steps, announced ${tr[0]?.total}, totals ${[...new Set(tr.map((e) => e.total))].join(',')}, ended ${tr.at(-1)?.done}/${tr.at(-1)?.total}; ${ticks} turns of the event loop, held at most ${held.toFixed(0)} ms; own settings: totals ${[...new Set(softEvents.map((e) => e.total))].join(' → ')}, ${fullThenMore ? 'stood full while lines remained' : 'never full before the end'}, ended ${softEvents.at(-1)?.done}/${softEvents.at(-1)?.total}`);
    }

    // UNIT-CAL-17: stopped by its signal: before it starts, between the detector runs, in the replays, while transcribing.
    {
      let made = 0;
      let freed = 0;
      const counted = (threshold: number) => {
        made++;
        const d = detector(threshold);
        const release = d.release?.bind(d);
        d.release = () => {
          freed++;
          release?.();
        };
        return d;
      };
      // `inRun`: stopped inside a detector run instead, at that frame of that run (the runs counted from 1).
      const stopAt = async (when: (stage: string, done: number) => boolean, inRun?: { run: number; frame: number }) => {
        const controller = new AbortController();
        const reason = new Error('stop');
        let after = 0;
        let calls = 0;
        let calledAfter = 0;
        let runs = 0;
        let framesAfter = 0; // frames the detector still heard after the stop
        const watched = (threshold: number) => {
          const d: Detector = counted(threshold);
          const run = ++runs;
          const isSpeech = d.isSpeech.bind(d);
          let frames = 0;
          d.isSpeech = (frame, level) => {
            if (controller.signal.aborted) framesAfter++;
            else if (inRun?.run === run && ++frames === inRun.frame) controller.abort(reason);
            return isSpeech(frame, level);
          };
          return d;
        };
        const t0 = Date.now();
        let error: unknown = null;
        try {
          await calibrate(normalRec.samples, normalRec.marks, {
            defaults: ROOM, detector: watched, model: 'oracle', signal: controller.signal,
            transcribe: async (clip) => {
              calls++;
              if (controller.signal.aborted) calledAfter++;
              return oracle(normalRec.truth)(clip);
            },
            onProgress: (stage, done) => {
              if (controller.signal.aborted) after++;
              else if (when(stage, done)) controller.abort(reason);
            },
          });
        } catch (err) {
          error = err;
        }
        return { stopped: error === reason, after, calls, calledAfter, runs, framesAfter, ms: Date.now() - t0 };
      };
      const early = new AbortController();
      early.abort(new Error('before'));
      made = 0;
      let before: unknown = null;
      await calibrate(normalRec.samples, normalRec.marks, { defaults: ROOM, detector: counted, signal: early.signal }).catch((err) => (before = err));
      const madeBefore = made;
      made = freed = 0;
      const inDetect = await stopAt((stage, done) => stage === 'detect' && done === 3);
      const detectBalance = made - freed;
      const midRun = await stopAt(() => false, { run: 2, frame: 600 });
      const midRunBalance = made - freed;
      const inReplay = await stopAt((stage, done) => stage === 'replay' && done === 66);
      const replayBalance = made - freed;
      const inWords = await stopAt((stage, done) => stage === 'transcribe' && done === 2);
      t.check('UNIT-CAL-17', 'stopped by its signal: one already aborted rejects at once with its reason and runs no detector; aborted after the 3rd detector run, inside the 2nd run (at its frame 600: it stops within the next 256 frames, 8 s of audio, and makes no 3rd detector), in the replays or after the 2nd line written out, it rejects with the reason at that step, reports nothing more, sends no more lines to the model, and every detector it made was given back',
        (before as Error)?.message === 'before' && madeBefore === 0 && inDetect.stopped && inDetect.after === 0 && inDetect.calls === 0 && detectBalance === 0
          && midRun.stopped && midRun.runs === 2 && midRun.framesAfter > 0 && midRun.framesAfter < 256 && midRun.after === 0 && midRun.calls === 0 && midRunBalance === 0
          && inReplay.stopped && inReplay.after === 0 && inReplay.calls === 0 && replayBalance === 0 && inWords.stopped && inWords.after === 0 && inWords.calls === 2 && inWords.calledAfter === 0 && made === freed,
        `already aborted: ${(before as Error)?.message}, ${madeBefore} detectors; at detect 3: ${inDetect.stopped ? 'stopped' : 'ran on'} in ${inDetect.ms} ms, ${detectBalance === 0 ? 'all given back' : `${detectBalance} kept`}; inside run 2: ${midRun.stopped ? 'stopped' : 'ran on'} ${midRun.framesAfter} frames later, ${midRun.runs} runs, ${midRunBalance === 0 ? 'all given back' : `${midRunBalance} kept`}; at replay 66: ${inReplay.stopped ? 'stopped' : 'ran on'}, ${inReplay.after} reports after; at line 2: ${inWords.calls} lines sent, ${inWords.calledAfter} after the stop`);
    }

    // UNIT-CAL-18: the notes as findings the page words in either language.
    {
      const bare = await calibrate(normalRec.samples, normalRec.marks, { defaults: ROOM, detector });
      const swapped = recordingOf(items, { gainDb: -22, freeSec: 15 });
      const r3mark = swapped.marks.find((m) => m.id === 'R3') as Mark;
      r3mark.text = 'Acest text nu are nimic de-a face cu ce s-a citit acolo, deloc.'; // what the model writes there is far from it
      const farOff = await run(swapped);
      const codes = (r: { findings: { code: string }[] }) => r.findings.map((f) => f.code).join(',');
      const own = paused.findings.find((f) => f.code === 'own');
      const quiet = soft.findings.find((f) => f.code === 'quiet-voice');
      const far = farOff.findings.find((f) => f.code === 'far');
      const sameCount = (r: { notes: string[]; findings: unknown[] }) => r.notes.filter((n) => !/^Language:/.test(n)).length === r.findings.length;
      t.check('UNIT-CAL-18', 'findings beside the notes, one for each: own settings with what they save (the cut sentences, the WER points), the room\'s settings suit, a quiet voice with its dB, no model, a sentence far from the script with its id (also on the result as far)',
        own?.code === 'own' && own.cut === paused.defaults.cut - paused.pick.cut && own.cut >= 1 && codes(normal).startsWith('room-suits') && quiet?.code === 'quiet-voice' && quiet.db === Math.round(soft.levels.speechAboveNoiseDb)
          && bare.findings.at(-1)?.code === 'no-model' && far?.code === 'far' && far.ids.join() === 'R3' && farOff.far.join() === 'R3'
          && [paused, normal, soft, bare, farOff].every(sameCount),
        `paused: ${codes(paused)} (${JSON.stringify(own)}); normal: ${codes(normal)}; soft: ${codes(soft)}; no model: ${codes(bare)}; swapped R3: ${codes(farOff)}, far ${farOff.far.join(',')}`);
    }

    // UNIT-CAL-19: the summary the result screens get (POST /calibrate's last line).
    {
      const sum = toSummary(paused, recordingOf([{ ...A, pauseAt: 2.27 }, B1, HI, B2, { ...A, pauseAt: 2.27 }, B1], { gainDb: -10 }).marks); // paused's marks
      const roomSum = toSummary(normal, normalRec.marks);
      const json = JSON.stringify(sum);
      t.check('UNIT-CAL-19', 'the summary: the verdict (own, or room), the room\'s and the picked settings and what each did, the read sentences and short replies, WER, the levels to 0.1 dB, the findings and far; how many settings were tried (297) and transcribed (the room\'s and the shortlist); no grid, lines or model text, under 4 KB',
        sum.verdict === 'own' && roomSum.verdict === 'room' && sum.pick.silenceMs === paused.pick.silenceMs && sum.room.silenceMs === ROOM.silenceMs && sum.counts.room.cut === paused.defaults.cut && sum.counts.pick.cut === 0
          && sum.read === 6 && sum.shortRead === 1 && roomSum.read === 7 && roomSum.shortRead === 2 && sum.wer.pick === paused.pick.wer && sum.tried === 297 && sum.transcribed === 1 + paused.shortlist.length
          && Number.isInteger(sum.levels.noiseDb * 10) && !/"lines"|"grid"|"said"|"notes"/.test(json) && json.length < 4096 && sum.findings.length === paused.findings.length,
        `${sum.verdict}: ${JSON.stringify(sum.pick)} against ${JSON.stringify(sum.room)}; read ${sum.read} (${sum.shortRead} short); ${sum.tried} tried, ${sum.transcribed} transcribed; ${json.length} bytes`);
    }

    // UNIT-CAL-08: npm run calibrate, on a recording in a scratch folder, its marks as Audacity labels, no model.
    const folder = scratch('calibrate');
    const cli = (args: string[]) => new Promise<{ code: number; out: string }>((resolve) => {
      execFile(process.execPath, [path.join(ROOT, 'scripts', 'calibrate.ts'), ...args], { env: { ...process.env, SETTINGS_FILE: path.join(folder, 'settings.json'), ENV_FILE: os.devNull }, timeout: 120000 },
        (err, stdout, stderr) => resolve({ code: (err as any)?.code ?? 0, out: `${stdout}${stderr}` }));
    });
    const rec = recordingOf([A, HI, B1, B2], { freeSec: 15 });
    const wav = path.join(folder, 'rec.wav');
    saveWav(wav, rec.samples);
    fs.writeFileSync(path.join(folder, 'labels.txt'), toLabels(rec.marks));
    const ok = await cli([wav, '--marks', path.join(folder, 'labels.txt'), '--no-model']);
    const written = fs.readdirSync(folder).sort().join(' ');
    const report = fs.existsSync(path.join(folder, 'rec.calibration.md')) ? fs.readFileSync(path.join(folder, 'rec.calibration.md'), 'utf8') : '';
    const json = fs.existsSync(path.join(folder, 'rec.calibration.json')) ? JSON.parse(fs.readFileSync(path.join(folder, 'rec.calibration.json'), 'utf8')) : null;
    const printed = await cli(['--script']);
    const printedMixed = await cli(['--script', '--mixed']);
    const wrongRate = path.join(folder, 'cd.wav');
    fs.writeFileSync(wrongRate, encodeWav(silence(1), 44100));
    const rate = await cli([wrongRate]);
    const few = path.join(folder, 'few');
    fs.mkdirSync(few);
    saveWav(path.join(few, 'three.wav'), recordingOf([A, B1, B2]).samples);
    const unmarked = await cli([path.join(few, 'three.wav'), '--no-model']);
    const leftInFew = fs.readdirSync(few).length;
    fs.rmSync(folder, { recursive: true, force: true });
    t.check('UNIT-CAL-08', 'npm run calibrate: with Audacity labels and no model, the report (.calibration.md with the G0 line, .calibration.json) is written beside the recording and nothing else; --script prints the 20 sentences (and part 3 with --mixed); a 44.1 kHz WAV is refused with how to convert it; a recording that does not hold the script is refused and nothing is written',
      ok.code === 0 && written === 'labels.txt rec.calibration.json rec.calibration.md rec.wav' && /Gate G0 \(#78\)/.test(report) && json?.pick?.vadThreshold > 0 && typeof json?.grid?.[0]?.lines === 'number'
        && /R20 /.test(printed.out) && !/M1 /.test(printed.out) && /M10 /.test(printedMixed.out) && /E5 /.test(printedMixed.out)
        && rate.code === 1 && /Expected 16 kHz audio, got 44100 Hz/.test(rate.out) && unmarked.code === 1 && /needs 20 sentences/.test(unmarked.out) && leftInFew === 1,
      `exit ${ok.code}, wrote ${written}; --script ${printed.out.split('\n').filter((l) => /^ {3}R\d/.test(l)).length} sentences; 44.1 kHz: exit ${rate.code}; no script: exit ${unmarked.code}, ${unmarked.out.trim().split('\n').at(-1)}`);

    // UNIT-CAL-14 (review of #79, findings 4 and 6): npm run calibrate stops before calibrating on marks that need a
    // check, and on a model it cannot use, named anywhere, before anything is written.
    const stops = scratch('calibrate-stops');
    const skipped = path.join(stops, 'skipped.wav');
    saveWav(skipped, burstScript({ skip: 6, freePause: true }).samples);
    const checkFirst = await cli([skipped, '--no-model']);
    const afterCheck = fs.readdirSync(stops).sort().join(' ');
    const checked = await cli([skipped, '--marks', path.join(stops, 'skipped.marks.json'), '--no-model']);
    const reported = fs.existsSync(path.join(stops, 'skipped.calibration.md'));
    const typo = path.join(stops, 'typo');
    fs.mkdirSync(typo);
    saveWav(path.join(typo, 'rec.wav'), burstScript().samples);
    const mistyped = await cli([path.join(typo, 'rec.wav'), '--no-model', '--models', 'parakeet-tdt-0.6b-v3x']);
    const afterTypo = fs.readdirSync(typo).join(' ');
    fs.rmSync(stops, { recursive: true, force: true });
    t.check('UNIT-CAL-14', 'npm run calibrate: marks found with a sentence skipped stop it before calibrating (exit 1, what to check and how, the marks written to check, no report), and the same marks passed back with --marks calibrate; a mistyped --models id stops it before the marks or the calibration, with nothing written',
      checkFirst.code === 1 && /The marks need a check/.test(checkFirst.out) && /R7 looks skipped/.test(checkFirst.out) && !/Calibrating/.test(checkFirst.out)
        && afterCheck === 'skipped.marks.json skipped.marks.txt skipped.wav' && checked.code === 0 && reported
        && mistyped.code === 1 && /Unknown model "parakeet-tdt-0\.6b-v3x"/.test(mistyped.out) && !/Calibrating|found \d+ sentences/.test(mistyped.out) && afterTypo === 'rec.wav',
      `skipped R7: exit ${checkFirst.code}, wrote ${afterCheck}; with --marks: exit ${checked.code}, report ${reported ? 'written' : 'missing'}; mistyped --models: exit ${mistyped.code}, ${mistyped.out.trim().split('\n').at(-1)}, left ${afterTypo}`);
  }
}

fs.rmSync(dir, { recursive: true, force: true });
// ---------- the one page about a commit (verdict.ts) ----------
{
  const run = (platform: string, suite: string, statuses: string[], id = '1') => ({
    id, commit: 'abc1234', dirty: false, machine: { os: { platform } },
    cases: statuses.map((status, n) => ({ suite, id: `X-${n + 1}`, title: 'a thing works', status, detail: status === 'fail' ? 'it did not' : '' })),
  }) as Parameters<typeof verdict>[0][number];
  const everything = Object.entries({ linux: GITHUB.Linux, win32: GITHUB.Windows, darwin: GITHUB.Mac }).flatMap(([platform, suites]) => suites.map((suite) => run(platform, suite, ['pass', 'pass'])));
  const yes = verdict([...everything, run('linux', 'unit', ['known'], '2')], { needed: GITHUB });
  const no = verdict([...everything, run('darwin', 'room', ['pass', 'fail'], '2')], { needed: GITHUB });
  const open = verdict(everything.filter((r) => !(r.machine.os.platform === 'darwin' && r.cases[0].suite === 'room')), { needed: GITHUB });
  const none = verdict([], { needed: null });
  const rerun = verdict([...everything, run('darwin', 'room', ['fail'], '0')], { needed: GITHUB });
  t.check('UNIT-VERDICT-01', 'one page about a commit: yes only when every part finished and nothing failed; a failure is named with where and what happened; a part that did not finish makes it not known; nothing ran is no yes; of a part run twice the newest counts',
    yes.safe && /^# Safe: yes/.test(yes.page) && yes.page.includes('on Linux, Windows and Mac') && !no.safe && /^# Safe: no\n/.test(no.page) && /virtual microphones, Mac\*\* \(X-2\): a thing works\. What happened: it did not/.test(no.page)
      && !open.safe && /^# Safe: not known yet/.test(open.page) && /- Real use[^\n]*\(Mac\)/.test(open.page) && !none.safe && rerun.safe,
    [yes, no, open, none, rerun].map((v) => v.page.split('\n')[0].slice(8)).join(', '));
  // The list of parts it waits for is what tests.yml runs.
  const yml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'tests.yml'), 'utf8');
  const [linux, others] = yml.split(/^  desktop:$/m);
  const suitesIn = (text: string) => [...text.matchAll(/^\s+suites: (.+)$/gm)].flatMap((m) => m[1].split(',')).sort().join();
  const [windows, mac] = ['windows-latest', 'inputs.mac'].map((os) => others.split('- name: ').filter((job) => job.split('runs-on')[0].includes(`os: ${os === 'inputs.mac' ? '${{ inputs.mac' : os}`)).map((job) => job.split('runs-on')[0]).join('\n'));
  t.check('UNIT-VERDICT-02', 'the parts the page waits for are the ones GitHub runs for a pull request (tests.yml), on each system',
    suitesIn(linux) === [...GITHUB.Linux].sort().join() && suitesIn(windows) === [...GITHUB.Windows].sort().join() && suitesIn(mac) === [...GITHUB.Mac].sort().join(), `Linux ${suitesIn(linux)}; Windows ${suitesIn(windows)}; Mac ${suitesIn(mac)}`);
}

// ---------- the tests of the tests: planted bugs, and the comparison with the approved version ----------
{
  const lost = PLANTED.filter(({ file, find, put }) => {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    return text.split(find).length !== 2 || put.includes(find);
  });
  t.check('UNIT-PLANT-01', 'every planted bug still finds its place in the code, once, and has a number of its own', !lost.length && new Set(PLANTED.map((b) => b.id)).size === PLANTED.length,
    lost.map((b) => `${b.id}: ${b.file} has changed there`).join('; ') || `${PLANTED.length} bugs`);

  const source = `import { a } from './a.ts';\nexport const f = (x: number, y?: string): boolean => {\n  if (process.env.DEBUG) g(1);\n  console.log('x' + 1);\n  h(x);\n  return x < 2 && !y;\n};\n`;
  const at = slips('f.ts', source);
  t.check('UNIT-PLANT-02', 'small slips: found where they are in the source, types and all; none in what is only printed or logged',
    at.every((s) => source.slice(s.at, s.end) === s.was) && at.map((s) => `${s.line} ${s.was} ${s.put}`).join('|') === '5 h(x); ;|6 && |||6 < <=|6 2 3|6 !y y', at.map((s) => `${s.line}: ${s.was} → ${s.put}`).join(', '));

  const before = { one: 10, two: 12, model: 40, delay: 900 };
  const says = (now: Partial<typeof before>) => worse({ ...before, ...now }, before).map((line) => line.split(':')[0].split(' ').slice(0, 2).join(' ')).join();
  t.check('UNIT-QUAL-01', 'worse than the approved version: more than 0.3 points more words wrong, a quarter slower; not by less, nor when better',
    says({}) === '' && says({ one: 10.2, two: 11, model: 48, delay: 1100 }) === '' && says({ one: 10.4 }) === 'one mic' && says({ two: 13 }) === 'two people' && says({ model: 60 }) === 'the model' && says({ delay: 1400 }) === 'a sentence',
    [says({ one: 10.6, two: 13, model: 60, delay: 1400 })].join());
}

t.finish();
