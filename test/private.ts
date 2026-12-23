// "Everything runs locally" checked: which computers the app talks to by itself. The desktop app is opened, its page
// loads and it is left alone for a few seconds, with Chromium's own network log on; the server transcribes a clip with
// every connection it opens written down. Neither may reach for anything but this computer. (A model download and the
// ElevenLabs cloud model do, but only when a person asks for them; no test does here.)
//
//   node test/private.ts                    needs Parakeet 110M and the voice detector in models/ (or MODELS_DIR)
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import { FIXTURE, ROOT, scratch, sleep, startServer, streamWav, suite } from './helpers.ts';

const electron = createRequire(import.meta.url)('electron') as unknown as string; // in Node this is the path to the Electron binary
const RECORDER = path.join(ROOT, 'test', 'record-connections.cjs');
const LOCAL = /^(127\.0\.0\.1|localhost|\[?::1\]?)$/;
const WATCH_MS = 6000; // Chromium asked for the spelling dictionary within a second of the window opening
const t = suite('private');

/** The host of an address as the logs write it: a URL, "host:port", "[::1]:port" or a bare host. */
const hostOf = (address: string) => address.replace(/^\w+:\/\//, '').replace(/[/?#].*$/, '').replace(/^.*@/, '').replace(/:\d+$/, '');
const list = (file: string) => (fs.existsSync(file) ? [...new Set(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean))] : []);
const recorded = (file: string) => ({ NODE_OPTIONS: `--require "${RECORDER.replaceAll('\\', '/')}"`, CONNECTIONS_FILE: file });

// ---------- the desktop app ----------
{
  const dir = scratch('private-app');
  const netLog = path.join(dir, 'net.json');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LT_TEST: '1', // hidden window, no microphone prompt
    MODEL: 'parakeet-ro-110m',
    SETTINGS_FILE: path.join(dir, 'settings.json'),
    PROFILES_FILE: path.join(dir, 'profiles.json'),
    TRANSCRIPTS_DIR: path.join(dir, 'transcripts'),
    CALIBRATION_DIR: path.join(dir, 'calibration'),
    ENV_FILE: process.platform === 'win32' ? 'NUL' : '/dev/null',
  };
  for (const name of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELEVENLABS_API_KEY']) delete env[name];
  const root = process.platform === 'linux' && process.getuid?.() === 0 ? ['--no-sandbox'] : []; // Chromium refuses its sandbox to root
  const app = spawn(electron, [...root, `--user-data-dir=${path.join(dir, 'data')}`, `--log-net-log=${netLog}`, ROOT], { env, stdio: 'ignore' });
  const ended = new Promise<void>((resolve) => app.once('exit', () => resolve()));
  // The page asks for app.js once it is really open: then the watch starts.
  const log = () => (fs.existsSync(netLog) ? fs.readFileSync(netLog, 'utf8') : '');
  let opened = false;
  for (const t0 = Date.now(); !opened && Date.now() - t0 < 60000 && app.exitCode === null; await sleep(500)) opened = /http:\/\/127\.0\.0\.1:\d+\/app\.js/.test(log());
  await sleep(WATCH_MS);
  app.kill('SIGTERM');
  if (!(await Promise.race([ended.then(() => true), sleep(12000).then(() => false)]))) app.kill('SIGKILL');
  await ended;
  const asked = [...new Set([...log().matchAll(/"(?:url|host)":"([^"]+)"/g)].map((m) => m[1] as string))].filter((a) => !/^(data|blob|devtools|chrome|file):/.test(a));
  const away = asked.filter((a) => !LOCAL.test(hostOf(a)));
  t.check('SMOKE-04', `the desktop app, opened and left alone for ${WATCH_MS / 1000} s, asks nothing of any other computer (Chromium's network log)`,
    opened && away.length === 0, !opened ? 'its page did not open' : away.length ? away.slice(0, 5).join(', ') : `${asked.length} addresses, all on this computer`);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows may still hold a file of the app that has just ended; the OS cleans its temp folder
  }
}

// ---------- the server ----------
{
  const dir = scratch('private-server');
  // The recorder itself first: a process that does reach out is noticed (the address does not exist, by design: RFC 2606).
  const probe = path.join(dir, 'probe.txt');
  await promisify(execFile)(process.execPath, ['-e', 'fetch("https://example.invalid/x").catch(() => {})'], { env: { ...process.env, HTTPS_PROXY: '', ...recorded(probe) } });
  const noticed = list(probe);

  const file = path.join(dir, 'server.txt');
  const server = await startServer({ env: recorded(file) });
  let lines = 0;
  try {
    lines = (await streamWav(server.port, [FIXTURE, '--speed', '3'])).finals.length;
  } finally {
    await server.stop();
  }
  const reached = list(file);
  const away = reached.filter((a) => !LOCAL.test(hostOf(a)));
  t.check('SMOKE-05', 'the server, from its start through a transcribed clip to its end, opens no connection to any other computer; the recorder notices one that is made on purpose',
    noticed.some((a) => a.startsWith('example.invalid')) && lines > 0 && away.length === 0,
    `${lines} lines; connections out: ${away.join(', ') || 'none'}; the recorder saw ${noticed.join(', ') || 'nothing'}`);
  fs.rmSync(dir, { recursive: true, force: true });
}
t.finish();
