import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import type { Config } from '../types/config.ts';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// API keys (and any variable below) can live in .env.local, which git ignores; see .env.example. Real environment
// variables win. The desktop app keeps the file in its data folder.
dotenv.config({ path: process.env.ENV_FILE ?? path.join(ROOT, '.env.local'), quiet: true });
// The desktop app keeps models in its user-data folder; from source they live in ./models.
export const MODELS_DIR = process.env.MODELS_DIR ?? path.join(ROOT, 'models');
// The installers also carry the default model and the voice detector (scripts/bundle.ts), so the app works the first
// time with no download; the desktop app says where they are. Read-only: downloads always go to MODELS_DIR.
export const BUNDLED_MODELS_DIR = process.env.BUNDLED_MODELS_DIR || null;

/**
 * Where a model file (or folder) is: in the models folder, else in the installer's copy, else where a download will
 * put it (the models folder). A copy in the models folder wins, so a model downloaded again is the one used.
 */
export function modelFile(name: string, own: string = MODELS_DIR, bundled: string | null = BUNDLED_MODELS_DIR): string {
  const mine = path.join(own, name);
  if (bundled && !fs.existsSync(mine) && fs.existsSync(path.join(bundled, name))) return path.join(bundled, name);
  return mine;
}

const env = process.env;
const num = (value: string | undefined, fallback: number) => (value === undefined || value === '' ? fallback : Number(value));

export const config: Config = {
  host: env.HOST ?? '127.0.0.1',
  port: num(env.PORT, 3000),
  publicPort: num(env.PUBLIC_PORT, num(env.PORT, 3000)), // the port people open (differs inside Docker)
  inDocker: env.IN_DOCKER === '1',
  transcriptsDir: env.TRANSCRIPTS_DIR ?? path.join(ROOT, 'transcripts'),
  settingsFile: env.SETTINGS_FILE ?? path.join(ROOT, '.settings.json'),
  profilesFile: env.PROFILES_FILE ?? path.join(ROOT, 'profiles.json'), // per-mic profiles: git and Docker leave it out
  calibrationDir: env.CALIBRATION_DIR ?? path.join(ROOT, 'calibration'), // speakers' recordings of the script (#83): git ignores it

  defaultModel: env.MODEL ?? 'canary-1b-v2',
  autoInstall: env.AUTO_INSTALL === '1', // download the starting model if it's missing (desktop app first run)
  language: env.LANGUAGE ?? 'ro',
  threads: num(env.THREADS, 4),

  whisper: {
    bin: env.WHISPER_SERVER_BIN ?? 'whisper-server',
    port: num(env.WHISPER_PORT, 0), // 0 = pick a free port, so several instances never collide
    // Optional names/jargon for the first sentence. Empty by default: when audio starts mid-sentence
    // Whisper can copy a generic prompt into the transcript.
    initialPrompt: env.INITIAL_PROMPT ?? '',
  },

  vad: {
    engine: env.VAD ?? 'silero', // 'silero' (neural, robust in rooms) or 'energy' (loudness threshold)
    sileroModel: modelFile('silero_vad.onnx'),
    sileroThreshold: num(env.VAD_THRESHOLD, 0.5), // lower (e.g. 0.35) picks up quieter, farther voices
    minRms: num(env.VAD_MIN_RMS, 0.006), // energy detector only
    noiseRatio: num(env.VAD_NOISE_RATIO, 3), // energy detector only
    silenceMs: num(env.VAD_SILENCE_MS, 700), // pause length that ends a sentence
    preRollMs: 300,
    minSpeechMs: 250,
    maxSegmentSec: num(env.VAD_MAX_SEGMENT_SEC, 20),
  },

  // Live guesses refresh at most this often; slower models automatically refresh less often.
  partialEverySec: num(env.PARTIAL_EVERY_SEC, 0.5),

  // The one cloud model: offered only with a key. The base URL picks a data-residency region (or, in tests, a stand-in).
  elevenlabs: {
    apiKey: env.ELEVENLABS_API_KEY ?? '',
    baseUrl: env.ELEVENLABS_BASE_URL || undefined,
  },

  // Microphones used at the same time: up to four, the number the page has colours and room for.
  maxMics: ((n) => (Number.isFinite(n) ? Math.min(4, Math.max(1, Math.floor(n))) : 4))(num(env.MAX_MICS, 4)),
  // With several mics, a mic ignores speech it hears this many dB less clearly than another mic (the other speaker).
  crosstalkDb: num(env.CROSSTALK_DB, 8),
};
