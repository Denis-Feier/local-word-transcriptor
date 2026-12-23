// The stress tier, server side (TESTING.md §14): hours-long synthetic meetings and what goes wrong in long meetings,
// against real servers. Groups run separately so run-all.ts can put them in parallel lanes.
//
//   node test/stress.ts --group meet [--short] [--hours 4] [--speed 8] [--recordings a.wav,b.wav]
//   node test/stress.ts --group mic3 | mic4 | load | cap [--models a,b] | eng | permic [--mic-models a,b] | conn,conc,tune,disk,cal
// Reports (per block and per 10 minutes) go to STRESS_OUT (run-all.ts: test-results/<run>/stress/).
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import type { Model } from '../types/model.ts';
import type { TestServer } from '../types/test.ts';
import { config } from '../lib/config.ts';
import { MODELS, isInstalled, isAvailable } from '../lib/models.ts';
import { wordKey } from '../lib/steady.ts';
import { MIC_TUNING_KEYS, TUNING, sanitizeMicTuning, sanitizeTuning } from '../lib/tuning.ts';
import { sharedWords } from '../lib/wer.ts';
import { SR, THERMAL_LEVELS, calibrationTake, capYoungGeneration, coolDown, cooledWords, processMemory, serverMemory, settledMemory, startServer, scratch, sleep, suite, thermalPressure, whyNotStarted } from './helpers.ts';
import { OPEN_FILES, OPEN_FILES_SLACK, WINDOWS, openFiles, processRows } from './system.ts';
import { CHUNK, MICS, SCRIPTS, Room, contentWords, finishedAfterDrop, heatIn, heatWords, heavy, hoursScript, judge, keepsUp, meeting, meetingFrom, memoryCheck, memoryWords, quantile, serverMemoryOk, sessionBlocks, table, truth, voices, windows } from './meeting.ts';

/** What play() records: every message with the audio sent when it arrived (sentSec), the probes and the memory samples. */
type Played = {
  finals: any[]; allFinals: any[]; partials: any[]; starts: Set<number>; errors: any[]; files: any[]; statuses: any[]; tuning: any[]; behind: any[];
  /** Per-mic settings (micSettings, the last one) and the answers to this client's profile changes (profileDone, profileRefused). */
  micSettings: any; profileAnswers: any[];
  /** Each mic's model and its state (micModels), every one received. */
  micModels: any[];
  unknown: any[]; sentSec: number; sentPerMic: number[]; probes: any[]; memory: any[]; heat: { at: number, level: number | null }[]; backlog: any[]; closed: boolean; ws: WebSocket; wallSec: number; missingFinals: number;
};
type PlayOptions = {
  speed?: number; saveAudio?: boolean; onChunk?: (i: number, r: Played, ws: WebSocket) => unknown; cutAt?: number; startAt?: number; probe?: boolean;
  waitMs?: number; room?: Room; from?: number; resume?: { name: string | null; samples: number } | null;
};

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const groups = option('--group', 'meet').split(',');
const short = args.includes('--short');
const hours = Number(option('--hours', 4));
const speed = Number(option('--speed', 8));
const recordings = option('--recordings', null);
const MODEL = option('--model', process.env.TEST_MODEL ?? 'parakeet-ro-110m');
const OUT = process.env.STRESS_OUT ?? scratch('stress-out');
fs.mkdirSync(OUT, { recursive: true });
const t = suite(`stress (${groups.join(', ')}${short ? ', short' : ''})`);
const run = promisify(execFile);
const STEP = CHUNK / SR;
// STRESS-ENG-04: an in-process model let go of leaves at most this much behind (MB, the footprint on macOS).
const SWITCH_MB = 100; // ENG-03's allowance for a whole meeting of switches

// ---------- the server, from outside ----------

// The server's memory as the system charges it (helpers.ts: its physical footprint on macOS), one reading; checks that
// compare two moments take settledMemory(), the median of a few.
const memoryNow = async (pid) => (await processMemory(pid)).mb;
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const usable = (id) => {
  const m = MODELS.find((x) => x.id === id);
  return m && isInstalled(m) && isAvailable(m, { whisperBin: config.whisper.bin });
};

/** The server and its descendants (a model's own process: whisper-server, Python, the Apple speech helper, Node for Parakeet Redux), with their memory in KB. */
function family(serverPid) {
  const rows = processRows();
  const members = new Set([serverPid]);
  for (let grew = true; grew;) {
    grew = false;
    for (const r of rows) if (members.has(r.ppid) && !members.has(r.pid)) members.add(r.pid), (grew = true);
  }
  return rows.filter((r) => members.has(r.pid));
}

/** A child process of the server (a model's own process: whisper-server, Python, the Apple speech helper), or null. */
const engineProcess = (serverPid, skip = new Set()) => family(serverPid).find((r) => r.pid !== serverPid && !skip.has(r.pid) && /whisper-server|python|apple-speech/i.test(r.cmd))?.pid ?? null;

/** Memory (MB) of the server and its model processes together: a model switched away from must give its memory back. */
const familyRss = (serverPid) => Math.round(family(serverPid).reduce((sum, r) => sum + r.rss, 0) / 1024);

// ---------- the client ----------

/**
 * Stream a meeting to a server as the page does (/ws?mics, 100 ms frames), at `speed` × real time (Infinity: as fast
 * as the server reads), with the script's events (settings, Clear) at their time. Every message is recorded with the
 * audio sent when it arrived (sentSec: the session's clock). Every 2 s the server is probed (a page file and a
 * WebSocket ping), every 10 s its memory is read. onChunk(i, r, ws) runs after each frame (async allowed);
 * cutAt (meeting seconds) drops the connection there without Stop; startAt (epoch ms) delays the first frame;
 * from (a frame index) starts the meeting there, and resume ({ name, samples }) is sent before any audio, as the page
 * does after a reconnect (#10); room: one Room can play a meeting on through several connections.
 */
async function play(server: TestServer, m: any, { speed: pace = speed, saveAudio = true, onChunk, cutAt = Infinity, startAt = 0, probe = true, waitMs = 300000, room = new Room(m), from = 0, resume = null }: PlayOptions = {}): Promise<Played> {
  const ws = new WebSocket(server.ws('?mics'));
  const r: Played = { finals: [], allFinals: [], partials: [], starts: new Set(), errors: [], files: [], statuses: [], tuning: [], behind: [], micSettings: null, profileAnswers: [], micModels: [], unknown: [], sentSec: from * STEP, sentPerMic: MICS.map(() => 0), probes: [], memory: [], heat: [], backlog: [], closed: false, ws, wallSec: 0, missingFinals: 0 };
  const finalIds = new Set();
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    const now = Date.now();
    if (msg.type === 'final') {
      finalIds.add(msg.id);
      const f = { ...msg, mic: msg.mic ?? 0, sentSec: r.sentSec, wall: now };
      r.allFinals.push(f);
      if (msg.text) r.finals.push(f);
      r.backlog.push({ sentSec: r.sentSec, waiting: r.starts.size - finalIds.size, behind: r.sentSec - msg.end });
    } else if (msg.type === 'partial') r.partials.push({ mic: msg.mic, id: msg.id, text: msg.text, sentSec: r.sentSec });
    else if (msg.type === 'vad') msg.speaking && r.starts.add(msg.id);
    else if (msg.type === 'error') r.errors.push({ message: msg.message, sentSec: r.sentSec });
    else if (msg.type === 'file') r.files.push(msg);
    else if (msg.type === 'status') r.statuses.push({ ...msg, wall: now });
    else if (msg.type === 'tuning') r.tuning.push(msg);
    else if (msg.type === 'behind') r.behind.push({ seconds: msg.seconds, sentSec: r.sentSec });
    else if (msg.type === 'micSettings') r.micSettings = msg;
    else if (msg.type === 'profileDone' || msg.type === 'profileRefused') r.profileAnswers.push(msg);
    else if (msg.type === 'micModels') r.micModels.push({ ...msg, sentSec: r.sentSec });
    // The heartbeat every 5 s (D6, #101) is known too: before it was, STRESS-MIC4-05 counted each one (90 in its 450 s).
    else if (!['models', 'mics', 'progress', 'options', 'heartbeat'].includes(msg.type)) r.unknown.push(msg);
  });
  ws.on('close', () => (r.closed = true));
  ws.on('error', () => (r.closed = true));
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  for (let t0 = Date.now(); !r.statuses.some((s) => s.state === 'ready');) {
    if (Date.now() - t0 > 600000) throw new Error('server not ready');
    await sleep(50);
  }
  if (resume) ws.send(JSON.stringify({ type: 'resume', ...resume })); // before any audio, as the page does
  ws.send(JSON.stringify({ type: 'options', saveAudio }));
  const timers: NodeJS.Timeout[] = [];
  if (probe) {
    let pinged = 0;
    ws.on('pong', () => pinged && r.probes.push({ kind: 'ping', ms: Date.now() - pinged, sentSec: r.sentSec }));
    timers.push(setInterval(async () => {
      const t0 = Date.now();
      try {
        await (await fetch(`${server.url}/`)).text();
        r.probes.push({ kind: 'http', ms: Date.now() - t0, sentSec: r.sentSec });
      } catch {
        r.probes.push({ kind: 'http', ms: Infinity, sentSec: r.sentSec });
      }
      if (ws.readyState === WebSocket.OPEN) (pinged = Date.now()), ws.ping();
    }, 2000));
    // The server's memory and what it is made of (#48): { mb, heap, external, native }.
    timers.push(setInterval(() => serverMemory(server).then((mem) => r.memory.push({ sentSec: r.sentSec, ...mem, wall: Date.now() })).catch(() => {}), 10000));
    // macOS's thermal pressure, by session time (§14.5 #24): the speed checks are known limits where it was heavy.
    timers.push(setInterval(() => thermalPressure().then((level) => r.heat.push({ at: r.sentSec, level })), 10000));
  }
  while (Date.now() < startAt) await sleep(2);
  const events = new Map<number, any>(m.events.filter((e) => e.type !== 'layout').map((e) => [Math.round(e.t / STEP), e]));
  const t0 = performance.now();
  let listed = 0; // the mics of the device list sent last
  for (let i = from; i < m.chunks && !r.closed; i++) {
    if (i * STEP >= cutAt) {
      ws.terminate();
      break;
    }
    const e = events.get(i);
    if (e?.type === 'tuning') ws.send(JSON.stringify(e.reset ? { type: 'tuning', reset: true } : { type: 'tuning', values: e.values }));
    if (e?.type === 'clear') ws.send(JSON.stringify({ type: 'reset' }));
    const frame = room.frame(i);
    if (frame) {
      const count = new Uint32Array(frame, 0, 1)[0];
      // As the page does before every capture's first audio: which device each mic holds (the room's mics are 0, 1, 2…).
      if (count !== listed) ws.send(JSON.stringify({ type: 'devices', mics: Array.from({ length: (listed = count) }, (_, mic) => mic) }));
      ws.send(frame);
      for (let mic = 0; mic < count; mic++) r.sentPerMic[mic] += CHUNK;
      r.sentSec += STEP;
    }
    await onChunk?.(i, r, ws);
    if (pace === Infinity) {
      while (ws.bufferedAmount > 4e6 && !r.closed) await sleep(5);
      if (i % 50 === 0) await new Promise((resolve) => setImmediate(resolve));
    } else {
      const wait = t0 + ((i + 1 - from) * 100) / pace - performance.now();
      if (wait > 3) await sleep(wait);
    }
  }
  r.wallSec = (performance.now() - t0) / 1000;
  if (!r.closed && cutAt === Infinity) {
    ws.send(JSON.stringify({ type: 'flush' }));
    const t1 = Date.now();
    while (!r.closed && Date.now() - t1 < waitMs && [...r.starts].some((id) => !finalIds.has(id))) await sleep(50);
    await sleep(300);
  }
  r.missingFinals = [...r.starts].filter((id) => !finalIds.has(id)).length;
  timers.forEach(clearInterval);
  return r;
}

const close = (ws: WebSocket) => new Promise((resolve) => (ws.readyState === WebSocket.CLOSED ? resolve() : (ws.once('close', resolve as () => void), ws.close()))) as Promise<void>;

/** Text for clips without one (real recordings): each transcribed alone, as the scenarios' references. */
async function fillTexts(server, voice) {
  for (const clips of voice.people) {
    for (const c of clips.filter((x) => x.text === null)) {
      const r = await play(server, meetingFrom([{ person: 0, start: 1, clip: c }], { mics: 1 }), { speed: Infinity, probe: false, saveAudio: false });
      await close(r.ws);
      c.text = r.finals.map((f) => f.text).join(' ');
      c.short = contentWords(c.text) < 3;
    }
  }
}

/** Two sentences on two mics, so the model has transcribed before a baseline is measured (its first runs allocate). */
async function warmUp(server, v) {
  const [a, b] = [v.people[0], v.people[1]].map((clips) => clips.find((c) => !c.short));
  await close((await play(server, meetingFrom([{ person: 0, start: 1, clip: a }, { person: 1, start: 2 + a.samples.length / SR, clip: b }]), { probe: false, saveAudio: false })).ws);
  await sleep(2000);
  fs.rmSync(server.transcripts, { recursive: true, force: true }); // its lines are not the test's
}

const voicesFor = async (server: TestServer, opts?: any) => {
  const v = await voices({ people: 3, recordings, ...opts });
  if (recordings) await fillTexts(server, v);
  return v;
};

/**
 * The server's memory after warm-up, in hours of meeting (#48; limits: serverMemoryOk in meeting.ts), as the system
 * charges it (the physical footprint on macOS). With what the memory is made of at the peak and at the end, and its
 * resident size at the end, to trace a failure.
 */
function serverMemoryCheck(samples, warmSec) {
  const mem = memoryCheck(samples.map((x) => ({ at: x.sentSec, value: x.mb })), warmSec);
  const parts = (x) => (x && Number.isFinite(x.heap) ? ` (heap ${x.heap} with ${x.used} in use, outside the heap ${x.external}, native ${x.native} MB)` : '');
  const peakAt = samples.find((x) => x.sentSec >= warmSec && x.mb === mem.peak);
  const end = samples.at(-1);
  const detail = `${end?.footprint ? 'footprint' : 'resident'}: ${memoryWords(mem)}${parts(peakAt)}; end ${end?.mb ?? '—'} MB${parts(end)}, resident ${end?.rss ?? '—'} MB`;
  return { ok: serverMemoryOk(mem), detail };
}

const lineList = (r) => r.finals.map((f) => ({ id: f.id, mic: f.mic, start: f.start, end: f.end, text: f.text, ms: f.ms, sentSec: f.sentSec }));
const p = (x, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : '—');
const pc = (a, b) => (b ? `${((100 * a) / b).toFixed(1)} %` : '—');

/** Judge a played meeting and write its report: per block and per 10-minute window, with the server's memory. */
function report(name, title, m, r, extra = '') {
  const items = truth(m);
  const blocks = sessionBlocks(m);
  const length = m.toSession(m.length);
  const j = judge(items, lineList(r), { groups: [...blocks, ...windows(length).map((w) => ({ ...w, window: true }))], partials: r.partials });
  const mem = (g) => {
    const s = r.memory.filter((x) => x.sentSec >= g.start && x.sentSec < g.end);
    const heat = heatIn(r.heat, g.start, g.end);
    return { 'Server MB': s.length ? s.at(-1).mb : '—', 'Heat (macOS)': heat === null ? '—' : (THERMAL_LEVELS[heat] ?? heat) };
  };
  const md = [
    `# ${title}`, '', `Voices: ${m.voice}. ${(length / 3600).toFixed(2)} h of meeting, ${m.utterances.length} utterances, ${r.finals.length} lines, streamed in ${(r.wallSec / 60).toFixed(1)} min.`, extra, '',
    '## Blocks', '', table(j.groups.filter((g) => !g.window), mem), '', '## Every 10 minutes', '', table(j.groups.filter((g) => g.window), mem), '',
    '## Lines that are wrong', '',
    ...j.lines.filter((l) => l.kind !== 'ok').slice(0, 50).map((l) => `- ${l.kind} · mic ${l.mic + 1} · ${p(l.start, 1)}–${p(l.end, 1)} s · ${l.text.slice(0, 90)}`),
    ...j.both.slice(0, 20).map(([a, b]) => `- both mics · ${p(a.start, 1)} s · mic ${a.mic + 1}: ${a.text.slice(0, 60)} · mic ${b.mic + 1}: ${b.text.slice(0, 60)}`),
  ];
  fs.writeFileSync(path.join(OUT, `${name}.md`), `${md.join('\n')}\n`);
  // Everything judged, for tracing a failure (TESTING.md §10): lines with their verdict, utterances caught or not.
  const plain = ({ clip, ...u }) => u;
  // memory: every sample of the server's memory, with what it is made of (#48).
  fs.writeFileSync(path.join(OUT, `${name}.json`), JSON.stringify({ lines: j.lines, utterances: j.utterances.map(plain), events: m.events, dropouts: m.dropouts, blocks: sessionBlocks(m), memory: r.memory, heat: r.heat }));
  console.log(`report: ${path.join(OUT, `${name}.md`)}`);
  return j;
}

/** Every line of every .txt in a transcripts folder. */
const txtLines = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort().filter((n) => n.endsWith('.txt')).flatMap((n) => fs.readFileSync(path.join(dir, n), 'utf8').split('\n').filter(Boolean)) : []);
/** Lines of a .txt that are not "[time] (Mic N: )text". */
const malformed = (txt) => txt.filter((l) => !/^\[(\d+:)?\d\d:\d\d\] (Mic \d: )?\S/.test(l));
/** How many lines of a .txt have an earlier time than the line before them on the same mic. */
function backwards(txt) {
  const last: Record<string, number> = {};
  let back = 0;
  for (const l of txt) {
    const [, h, mm, ss, mic] = l.match(/^\[(?:(\d+):)?(\d\d):(\d\d)\] (?:Mic (\d): )?/) ?? [];
    const sec = Number(h ?? 0) * 3600 + Number(mm) * 60 + Number(ss);
    const k = mic ?? '1';
    if (sec < (last[k] ?? 0)) back++;
    last[k] = sec;
  }
  return back;
}

/** The transcript and audio files of a played meeting (STRESS-MEET-09). */
function checkFiles(dir, r, clears, length) {
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
  const txt = txtLines(dir);
  const problems: string[] = [];
  if (txt.length !== r.finals.length) problems.push(`${txt.length} lines in .txt for ${r.finals.length} lines sent`);
  const bad = malformed(txt);
  if (bad.length) problems.push(`${bad.length} lines not "[time] (Mic N: )text", e.g. ${JSON.stringify(bad[0])}`);
  const hourly = txt.filter((l) => /^\[\d+:\d\d:\d\d\]/.test(l)).length;
  const late = r.finals.filter((f) => f.start >= 3600).length;
  if (hourly !== late) problems.push(`${hourly} lines with [h:mm:ss], ${late} lines after the first hour`);
  const back = backwards(txt);
  if (back) problems.push(`times go back ${back}× on a mic`);
  const wavs = names.filter((n) => n.endsWith('.wav'));
  for (let mic = 0; mic < r.sentPerMic.filter(Boolean).length; mic++) {
    const files = wavs.filter((n) => Number(n.match(/-mic(\d)\.wav$/)?.[1] ?? 1) === mic + 1); // <stamp>.wav: one mic
    let bytes = 0;
    for (const n of files) {
      const buf = fs.readFileSync(path.join(dir, n)).subarray(0, 44);
      const size = fs.statSync(path.join(dir, n)).size;
      if (buf.readUInt32LE(4) !== size - 8 || buf.readUInt32LE(40) !== size - 44) problems.push(`${n}: header says ${buf.readUInt32LE(40)} bytes, file has ${size - 44}`);
      bytes += size - 44;
    }
    if (files.length !== clears + 1) problems.push(`mic ${mic + 1}: ${files.length} WAV files for ${clears + 1} transcripts`);
    if (Math.abs(bytes / 2 - r.sentPerMic[mic]) > CHUNK) problems.push(`mic ${mic + 1}: WAVs hold ${(bytes / 2 / SR).toFixed(1)} s, ${(r.sentPerMic[mic] / SR).toFixed(1)} s sent`);
  }
  return { ok: !problems.length, detail: problems.join('; ') || `${txt.length} lines in ${names.filter((n) => n.endsWith('.txt')).length} .txt, ${wavs.length} WAVs (${(length / 3600).toFixed(1)} h per mic) with correct headers` };
}

const probeMax = (r) => Math.max(0, ...r.probes.map((x) => x.ms));
/** The server's DEBUG log next to the reports: [final #n mic m] lines, drops, [mics] gate reports (TESTING.md §10). */
const keepLog = (server, name) => server?.log && fs.writeFileSync(path.join(OUT, `${name}-server.log`), server.log());
const rate = (x) => (x.n ? x.caught / x.n : 1);

/**
 * Steady live text (#26) over a whole meeting: every live text of a sentence must be the one before plus words
 * (compared as the page compares them: without case or punctuation), so no word shown is ever taken back.
 */
function steadyCheck(partials) {
  const keys = (text) => String(text ?? '').split(/\s+/).map(wordKey).filter(Boolean);
  const byId = new Map();
  for (const x of partials) byId.set(x.id, [...(byId.get(x.id) ?? []), x.text]);
  let broken = 0;
  let example = '';
  for (const [id, texts] of byId) {
    for (let i = 1; i < texts.length; i++) {
      const [a, b] = [keys(texts[i - 1]), keys(texts[i])];
      if (a.length <= b.length && a.every((k, j) => k === b[j])) continue;
      broken++;
      example ||= `#${id}: ${JSON.stringify(texts[i - 1])} → ${JSON.stringify(texts[i])}`;
      break;
    }
  }
  return { sentences: byId.size, guesses: partials.length, broken, example };
}

/** Where the model ran, from the status messages: the devices of every ready status, and whether it ever left the GPU. */
function devices(statuses: any[]) {
  const ready = statuses.filter((s) => s.state === 'ready');
  const seen = [...new Set<string>(ready.map((s) => s.device ?? 'unknown'))];
  const fallback = ready.find((s) => s.fallback)?.fallback ?? null;
  const gpu = ready.length > 0 && seen.every((d) => /^GPU/.test(d)) && !fallback;
  return { seen, gpu, fallback, detail: `${seen.join(', ') || 'no ready status'}${fallback ? `; fallback: ${String(fallback).split('\n')[0].slice(0, 100)}` : ''}` };
}

// ---------- MEET, MIC3 and MIC4: hours-long meetings ----------

/**
 * A long meeting on `mics` mics. Two: the whole script (the meet group). Three: two hours with MAX_MICS=3, a room
 * that allows fewer mics than the app can take (the mic3 group). Four: the most the app takes, on the server's own
 * default, with a mic leaving and coming back, the settings changed and a Clear on the way (the mic4 group).
 */
async function longMeeting(mics = 2) {
  const three = mics === 3;
  const four = mics === 4;
  const minutes = four ? (short ? SCRIPTS.mic4short : SCRIPTS.mic4) : three ? SCRIPTS.mic3 : short ? SCRIPTS.short : hours === 4 ? SCRIPTS.full : hoursScript(hours);
  // Its speed is judged, so it starts on a Mac that is not hot from the group before it (§14.5 #24).
  const cooled = await coolDown();
  // V8's young generation capped at 32 MB: at 8× it grew to 128 MB, which the memory checks read as growth (§14.5 #22)
  const server = await startServer({ model: MODEL, env: { ...(three ? { MAX_MICS: '3' } : {}), NODE_OPTIONS: capYoungGeneration() } });
  try {
    const v = await voicesFor(server, { people: Math.max(3, mics) });
    const m = meeting(v, { minutes, mics });
    const length = m.toSession(m.length);
    console.log(`${four ? 'four mics' : three ? 'three mics' : 'meeting'}: ${(length / 3600).toFixed(2)} h, ${m.utterances.length} utterances, ${v.source}, ${speed}× → ~${(length / speed / 60).toFixed(0)} min; `
      + `the server's young generation ≤ 32 MB (${capYoungGeneration('')}); ${cooledWords(cooled)}`);
    await warmUp(server, v);
    const filesBefore = await openFiles(server.pid);
    const r = await play(server, m);
    await close(r.ws);
    await sleep(3000);
    const filesAfter = await openFiles(server.pid);
    const name = four ? 'mic4' : three ? 'mic3' : 'meeting';
    const j = report(name, four ? `Four mics, ${(length / 3600).toFixed(1)} hours` : three ? 'Three mics, 2 hours' : `Meeting, ${(length / 3600).toFixed(1)} hours`, m, r);
    const B = Object.fromEntries(j.groups.filter((g) => !g.window).map((g) => [g.name, g]));
    const blocks = Object.values(B);
    const easy = blocks.filter((g) => ['R', 'presentation', 'break', 'R2'].includes(g.name));
    const hard = blocks.filter((g) => !easy.includes(g));
    const attribution = easy.every((g) => g.wrong + g.both === 0) && hard.every((g) => (g.wrong + g.both) <= 0.01 * Math.max(1, g.lines));
    const attrDetail = blocks.map((g) => `${g.name} ${g.wrong}+${g.both}/${g.lines}`).join(', ');
    const caught = rate(j.all.solo) >= 0.98 && rate(j.all.overlapped) >= 0.9;
    const caughtDetail = `solo ${pc(j.all.solo.caught, j.all.solo.n)}, overlapped ${pc(j.all.overlapped.caught, j.all.overlapped.n)}`;
    const drift = blocks.filter((g) => Number.isFinite(g.offset)).map((g) => ({ name: g.name, d: g.offset - B.R.offset }));
    const keptUp = keepsUp(B.R, B.R2);
    // The speed checks judge R′ against R: one that fails while macOS was heavy in R′ is a known limit (§14.5 #24). A hot
    // R alone excuses nothing: it only makes R′ easier to match.
    const heat = heatIn(r.heat, B.R2.start, B.R2.end);
    const keepsDetail = `solo lines' delay p95 R ${p(B.R.soloDelayP95)} s → R′ ${p(B.R2.soloDelayP95)} s (all lines ${p(B.R.delayP95)} → ${p(B.R2.delayP95)} s); `
      + `model ${p(B.R.modelMs, 0)} → ${p(B.R2.modelMs, 0)} ms${heatWords(heat)}`;
    const { ok: memOk, detail: memDetail } = serverMemoryCheck(r.memory, Math.min(1800, 0.25 * length));
    if (four) {
      // As MEET and MIC3 judge them, with the changes block among the hard ones: a mic that leaves takes its person's
      // home with it (those lines may go anywhere, as truth() says), and the speaker plays in the room.
      // The hard blocks together: in this hour they hold 56–107 lines each, 1 % of one is less than a line, and the
      // rule said "none" where it means "few" (one misheard sentence end failed a block on 2026-12-20, TESTING.md §13).
      const hardWrong = hard.reduce((n, g) => n + g.wrong + g.both, 0);
      const hardLines = hard.reduce((n, g) => n + g.lines, 0);
      const attributed = easy.every((g) => g.wrong + g.both === 0) && hardWrong <= 0.01 * Math.max(1, hardLines);
      t.check('STRESS-MIC4-01', 'four mics: every line on the right mic (none in the easy blocks, ≤ 1 % of the hard ones\' lines together), nothing lost, no phantom lines',
        attributed && caught && j.all.phantom === 0, `wrong+both/lines: ${attrDetail}; the hard blocks together ${hardWrong}/${hardLines}; ${caughtDetail}; phantom ${j.all.phantom}`);
      const perMic = MICS.map((_, mic) => r.finals.filter((f) => f.mic === mic).length);
      const outside = r.finals.filter((f) => !(f.mic >= 0 && f.mic < mics)).length;
      t.check('STRESS-MIC4-02', 'four mics: each of the four has its own lines, and no line names a mic that is not there',
        perMic.every((n) => n > 0) && outside === 0, `lines per mic ${perMic.join(', ')}; ${outside} on another mic number`);
      const noDrift = drift.every((x) => Math.abs(x.d) <= 0.1);
      t.check('STRESS-MIC4-03', 'four mics: no clock drift, keeps up, memory flat', noDrift && keptUp && memOk,
        `drift ${drift.map((x) => `${x.name} ${p(x.d)}`).join(', ')}; ${keepsDetail}; ${memDetail}`, { known: noDrift && memOk && heavy(heat) });
      const files = checkFiles(server.transcripts, r, m.events.filter((e) => e.type === 'clear').length, length);
      t.check('STRESS-MIC4-04', 'four mics: every line in the .txt, a WAV per mic and transcript as long as the audio that mic sent (the fourth mic leaves twice)', files.ok, files.detail);
      const layouts = m.events.filter((e) => e.type === 'layout').map((e) => e.count);
      t.check('STRESS-MIC4-05', 'four mics: the server answers within 500 ms throughout, no error, open files back to the baseline',
        probeMax(r) <= 500 && r.errors.length === 0 && r.unknown.length === 0 && filesAfter <= filesBefore + OPEN_FILES_SLACK,
        `slowest of ${r.probes.length} probes: ${probeMax(r)} ms; ${r.errors.length} errors${r.errors[0] ? ` (${r.errors[0].message})` : ''}; ${r.unknown.length} unknown messages; `
        + `${OPEN_FILES} ${filesBefore} → ${filesAfter}; mics sent: 4${layouts.map((c) => ` → ${c}`).join('')}`);
      return;
    }
    if (three) {
      t.check('STRESS-MIC3-01', 'three mics for 2 hours: lines on the right mic, nothing lost, no phantom lines',
        attribution && caught && j.all.phantom === 0, `wrong+both/lines: ${attrDetail}; ${caughtDetail}; phantom ${j.all.phantom}`);
      const noDrift = drift.every((x) => Math.abs(x.d) <= 0.1);
      t.check('STRESS-MIC3-02', 'three mics: no clock drift, keeps up, memory flat', noDrift && keptUp && memOk,
        `drift ${drift.map((x) => `${x.name} ${p(x.d)}`).join(', ')}; ${keepsDetail}; ${memDetail}`, { known: noDrift && memOk && heavy(heat) });
      return;
    }
    t.check('STRESS-MEET-01', 'every line on the right mic (none in the easy blocks, ≤ 1 % in the hard ones)', attribution, `wrong+both/lines: ${attrDetail}`);
    t.check('STRESS-MEET-02', 'nothing lost: ≥ 98 % of solo and ≥ 90 % of overlapped utterances caught', caught, caughtDetail);
    t.check('STRESS-MEET-03', 'no phantom lines (silence, the break, door slams and typing)', j.all.phantom === 0, `${j.all.phantom} phantom lines; break block: ${B.break?.lines ?? '—'} lines`);
    const wer = B.R.wer.map((w, mic) => ({ mic, r: w, r2: B.R2.wer[mic] }));
    t.check('STRESS-MEET-04', 'accuracy holds: WER in R′ at most 2 points above R', wer.every((w) => w.r2 <= w.r + 0.02), wer.map((w) => `mic ${w.mic + 1} ${pc(w.r, 1)} → ${pc(w.r2, 1)}`).join(', '));
    t.check('STRESS-MEET-05', 'no clock drift: every block within 0.1 s of R', drift.every((x) => Math.abs(x.d) <= 0.1), drift.map((x) => `${x.name} ${p(x.d)}`).join(', '));
    t.check('STRESS-MEET-06', 'keeps up: solo lines\' delay and model time in R′ as in R', keptUp, keepsDetail, { known: heavy(heat) });
    t.check('STRESS-MEET-07', 'live text to the end: live guesses in R′ ≥ 80 % of R', B.R2.partials >= 0.8 * B.R.partials, `${B.R.partials} → ${B.R2.partials}${heatWords(heat)}`, { known: heavy(heat) });
    t.check('STRESS-MEET-08', 'server memory after warm-up: its low point and median rise ≤ 50 MB and ≤ 10 MB per hour; its peak ≤ 400 MB above the first 30 min, and back down after it (last 10 min ≤ 50 MB above)', memOk, memDetail);
    const files = checkFiles(server.transcripts, r, m.events.filter((e) => e.type === 'clear').length, length);
    t.check('STRESS-MEET-09', 'files: every line in the .txt with hour times, WAVs as long as the audio sent', files.ok, files.detail);
    t.check('STRESS-MEET-10', 'the server answers within 500 ms throughout', probeMax(r) <= 500, `slowest of ${r.probes.length} probes: ${probeMax(r)} ms`);
    const pres = B.presentation;
    const presLines = j.lines.filter((l) => { const mid = (l.start + l.end) / 2; return pres && mid >= pres.start && mid < pres.end; });
    const longest = Math.max(0, ...presLines.filter((l) => l.mic === 0).map((l) => l.end - l.start));
    const strays = presLines.filter((l) => l.mic === 1 && l.kind !== 'ok').length;
    t.check('STRESS-MEET-11', 'the presentation: pieces ≤ 20 s, nothing on mic 2 but its questions, accuracy kept',
      pres && longest <= 20.5 && strays === 0 && pres.wer[0] <= B.R.wer[0] + 0.03, `longest piece ${p(longest, 1)} s, ${strays} stray lines on mic 2, WER ${pc(pres?.wer[0] ?? NaN, 1)} vs R ${pc(B.R.wer[0], 1)}`);
    t.check('STRESS-MEET-12', 'open files back to the baseline after the client leaves', filesAfter <= filesBefore + OPEN_FILES_SLACK, `${OPEN_FILES} ${filesBefore} → ${filesAfter}`);
    const steady = steadyCheck(r.partials);
    t.check('STRESS-MEET-13', 'steady live text for the whole meeting: every live text extends the one before, no word taken back (#26)', steady.broken === 0,
      `${steady.guesses} live texts for ${steady.sentences} sentences; ${steady.broken} sentence(s) with text taken back${steady.example ? `, e.g. ${steady.example}` : ''}`);
    const dev = devices(r.statuses);
    t.check('STRESS-MEET-14', 'the model stays on the GPU for the whole meeting (no move to the CPU)', dev.gpu, dev.detail);
  } finally {
    keepLog(server, four ? 'mic4' : three ? 'mic3' : 'meeting');
    await server.stop();
  }
}

// ---------- LOAD: more speech than the model can take ----------

async function overload(model, minutes, label) {
  const server = await startServer({ model, timeoutMs: 600000 });
  try {
    const v = await voicesFor(server);
    const m = meeting(v, { minutes: { R: minutes } });
    await warmUp(server, v);
    const before = await settledMemory(server.pid);
    let httpMax = 0;
    let peak = before;
    const prober = setInterval(async () => {
      memoryNow(server.pid).then((mb) => (peak = Math.max(peak, mb))).catch(() => {});
      const t0 = Date.now();
      try {
        await (await fetch(`${server.url}/`)).text();
        httpMax = Math.max(httpMax, Date.now() - t0);
      } catch {
        httpMax = Infinity;
      }
    }, 1000);
    const r = await play(server, m, { speed: Infinity, waitMs: 3600000, saveAudio: false });
    await sleep(15000);
    const after = await settledMemory(server.pid);
    const up = alive(server.pid);
    await close(r.ws);
    // Memory a process has used stays with it, so the question is whether a second overload needs more again.
    const again = await play(server, m, { speed: Infinity, waitMs: 3600000, saveAudio: false, probe: false });
    await close(again.ws);
    await sleep(15000);
    const afterAgain = await settledMemory(server.pid);
    clearInterval(prober);
    const perId = new Map();
    for (const f of r.allFinals) perId.set(f.id, (perId.get(f.id) ?? 0) + 1);
    const once = [...r.starts].every((id) => perId.get(id) === 1);
    const ordered = [0, 1].every((mic) => r.finals.filter((f) => f.mic === mic).every((f, i, a) => !i || f.start > a[i - 1].start));
    await sleep(500);
    const txt = fs.readdirSync(server.transcripts).filter((n) => n.endsWith('.txt')).flatMap((n) => fs.readFileSync(path.join(server.transcripts, n), 'utf8').split('\n').filter(Boolean));
    const expected = r.finals.length + again.finals.length;
    const worst = r.backlog.reduce((w, b) => (b.behind > w.behind ? b : w), { behind: 0, waiting: 0 });
    // Told once more than 30 s behind (#9), and the warning cleared once the queue is done.
    const told = worst.behind <= 30 || (r.behind.some((b) => b.seconds >= 30) && r.behind.at(-1)?.seconds === 0);
    console.log(`${label}: ${minutes} min of meeting sent in ${p(r.wallSec, 0)} s; the last line came ${p(worst.behind, 0)} s of audio behind with ${worst.waiting} sentences waiting`);
    t.check('STRESS-LOAD-01', `overload (${label}): the server stays up and answers within 1 s`, up && httpMax <= 1000, `alive ${up}; slowest page request ${httpMax} ms; ${minutes} min sent in ${p(r.wallSec, 0)} s`);
    t.check('STRESS-LOAD-02', `overload (${label}): every sentence gets exactly one final, in order, all in the .txt`, once && r.missingFinals === 0 && ordered && txt.length === expected,
      `${r.starts.size} sentences, ${r.missingFinals} without a final, ${[...perId.values()].filter((n) => n > 1).length} with several; in order per mic ${ordered}; ${txt.length} .txt lines for ${expected} (both overloads)`);
    t.check('STRESS-LOAD-03', `overload (${label}): a second overload needs at most 50 MB more than the first`, afterAgain - after <= 50,
      `${before} MB before, peak ${peak} MB, ${after} MB after the first, ${afterAgain} MB after the second`);
    t.check('STRESS-LOAD-04', `(D1) overload (${label}): the page is told that transcription is behind`, told,
      `at worst ${p(worst.behind, 0)} s of audio behind with ${worst.waiting} sentences waiting; told ${r.behind.map((b) => `${b.seconds} s`).join(', ') || 'nothing'}`);
  } finally {
    await server.stop();
  }
}

// ---------- CAP: can each model keep up with a meeting, with room to spare? ----------

async function capacity() {
  // --models a,b: just those. Never the cloud model (TESTING.md §2 rule 9: it bills the user and sends the audio away).
  const ids = (option('--models', null)?.split(',') ?? MODELS.map((m) => m.id)).filter((id) => usable(id) && !MODELS.find((m) => m.id === id)?.cloud);
  const v = await voices({ people: 3 });
  const m = meeting(v, { minutes: { R: 15 } });
  const length = m.toSession(m.length);
  const rows: string[] = [];
  const noise: string[] = []; // CAP-03, per model
  const onGpu: [string, ReturnType<typeof devices>][] = []; // [id, devices()] of every model that can use the GPU (Apple's speech picks its own chip; sherpa-onnx has none)
  for (const id of ids) {
    const server = await startServer({ model: id, timeoutMs: 900000 }).catch((err) => ({ error: err })) as TestServer & { error?: Error };
    if (server.error) {
      t.check('STRESS-CAP-01', `${id} keeps up with a meeting at 2× real time`, false, whyNotStarted(server.error));
      continue;
    }
    try {
      const r = await play(server, m, { speed: 2, saveAudio: false, waitMs: 1800000 });
      await close(r.ws);
      const delays = (from, to) => r.finals.filter((f) => f.end >= from && f.end < to).map((f) => f.sentSec - f.end);
      // Lines also wait for overlapping speech on the other mic, which spreads the delay's tail by seconds with the
      // conversation; the median and the model's own time show whether the model itself falls behind.
      const first = quantile(delays(0, 300), 0.5);
      const last = quantile(delays(length - 300, Infinity), 0.5);
      const busy = r.finals.reduce((s, f) => s + (f.ms ?? 0), 0) / 1000 / r.wallSec;
      const j = judge(truth(m), lineList(r));
      const ok = last <= first + 2 && busy <= 0.8 && r.missingFinals === 0;
      // The recommended models (#28) and the tier's own model must keep up; another that cannot is a known limit (◌).
      const model = MODELS.find((x) => x.id === id) as Model; // ids come from the catalogue
      const required = model.tier === 'recommended' || id === MODEL;
      const dev = devices(r.statuses);
      if (model.engine !== 'apple-speech' && model.engine !== 'sherpa-onnx') onGpu.push([id, dev]); // sherpa-onnx: CPU only (#60)
      rows.push(`| ${id} | ${ok ? 'yes' : 'no'} | ${dev.seen.join(', ')} | ${p(first, 1)} → ${p(last, 1)} s (p95 ${p(quantile(delays(0, 300), 0.95), 1)} → ${p(quantile(delays(length - 300, Infinity), 0.95), 1)}) | ${p(quantile(r.finals.map((f) => f.ms), 0.5), 0)} ms | ${(busy * 100).toFixed(0)} % | ${pc(j.all.solo.caught, j.all.solo.n)} | ${j.all.wrong} |`);
      t.check('STRESS-CAP-01', `${id} keeps up with a meeting at 2× real time`, ok,
        `median delay first 5 min ${p(first, 1)} s, last 5 min ${p(last, 1)} s (audio); model busy ${(busy * 100).toFixed(0)} % of the time; ${r.missingFinals} never finished; on ${dev.detail}${required ? '' : '; not a recommended model'}`, { known: !required });
      // CAP-03: then nobody speaks: the coffee break's room noise, a door, chairs and typing, and its last minute digital
      // silence on every mic. Every line is invented. Whisper and LLM decoders (Qwen3-ASR) are the likeliest to write
      // text on noise, and MEET-03 judges only the tier's own model. A decoding stopped for repeating is counted too.
      const quiet = meeting(v, { minutes: { break: 4 } });
      quiet.dropouts.push(...[0, 1].map((mic) => ({ mic, start: quiet.length - 62, end: quiet.length })));
      const stoppedBefore = (server.log?.().match(/kept the text before it/g) ?? []).length;
      const q = await play(server, quiet, { speed: 4, saveAudio: false, waitMs: 300000, probe: false });
      await close(q.ws);
      const invented = q.finals.filter((f) => String(f.text).trim());
      const stopped = (server.log?.().match(/kept the text before it/g) ?? []).length - stoppedBefore;
      noise.push(`| ${id} | ${invented.length} | ${stopped} | ${invented.slice(0, 2).map((f) => JSON.stringify(String(f.text).slice(0, 50))).join(', ') || '—'} |`);
      t.check('STRESS-CAP-03', `${id} invents nothing on 4 min of room noise, transients and silence`, invented.length === 0 && stopped === 0,
        `${invented.length} line(s)${invented.length ? `, e.g. ${JSON.stringify(String(invented[0].text).slice(0, 80))}` : ''}; ${stopped} decoding(s) stopped for repeating${required ? '' : '; not a recommended model'}`, { known: !required });
    } finally {
      await server.stop();
    }
  }
  fs.writeFileSync(path.join(OUT, 'capacity.md'), ['# Model capacity: block R (15 min, two people) at 2× real time', '',
    '| Model | Keeps up | Runs on | Median delay, first → last 5 min | Model time per sentence | Model busy | Solo caught | Wrong mic |', '|---|---|---|---|---|---|---|---|', ...rows, '',
    '## Nobody speaking: 4 min of room noise, transients and silence (STRESS-CAP-03)', '',
    '| Model | Lines invented | Decodings stopped for repeating | Examples |', '|---|---|---|---|', ...noise, ''].join('\n'));
  const moved = onGpu.filter(([, d]) => !d.gpu);
  if (onGpu.length) {
    t.check('STRESS-CAP-02', 'every local model ran on the GPU throughout its run (none moved to the CPU)', moved.length === 0,
      moved.length ? moved.map(([id, d]) => `${id}: ${d.detail}`).join('; ') : `${onGpu.length} models: ${onGpu.map(([id, d]) => `${id} ${d.seen.join('/')}`).join(', ')}`);
  }
}

// ---------- CONN, CONC, TUNE, DISK: connections, several clients, settings, files ----------

async function connections() {
  const server = await startServer({ model: MODEL });
  try {
    const v = await voices({ people: 3 });
    const clips = v.people[0].filter((c) => !c.short);
    const cycles = short ? 30 : 200;
    const warm = Math.max(5, cycles / 10); // the baseline once the model has transcribed a few sentences
    let files0;
    let mem0;
    let normal = 0;
    let cut = 0;
    for (let i = 0; i < cycles; i++) {
      if (i === warm) {
        await sleep(2000);
        [files0, mem0] = [await openFiles(server.pid), await settledMemory(server.pid)];
      }
      const c = clips[i % clips.length];
      const m = meetingFrom([{ person: 0, start: 1, clip: c }]);
      const cutting = i % 4 === 3;
      const r = await play(server, m, { probe: false, saveAudio: i % 3 === 0, cutAt: cutting ? 1 + 0.6 * (c.samples.length / SR) : Infinity, waitMs: 30000 });
      if (cutting) cut++;
      else {
        normal += r.finals.length;
        await close(r.ws);
      }
    }
    await sleep(4000);
    const [files1, mem1] = [await openFiles(server.pid), await settledMemory(server.pid)];
    const answers = (await fetch(`${server.url}/`)).status === 200;
    const txt = fs.readdirSync(server.transcripts).filter((n) => n.endsWith('.txt')).flatMap((n) => fs.readFileSync(path.join(server.transcripts, n), 'utf8').split('\n').filter(Boolean));
    t.check('STRESS-CONN-01', `${cycles} connections opened and closed: open files and memory back, the server answers`, files1 <= files0 + OPEN_FILES_SLACK && mem1 - mem0 <= 30 && answers,
      `after ${warm} connections → after ${cycles}: ${OPEN_FILES} ${files0} → ${files1}; memory ${mem0} → ${mem1} MB; answers ${answers}`);
    t.check('STRESS-CONN-02', 'every sentence cut off by a closing connection is in a transcript file', txt.length - normal >= cut,
      `${txt.length} .txt lines: ${normal} from finished connections, ${txt.length - normal} from ${cut} cut off`);
  } finally {
    await server.stop();
  }
}

/**
 * Flaky Wi-Fi (#10, D2): the connection drops many times during a meeting and the page reconnects at once, telling the
 * server the transcript's name and how much audio it had sent (web/app.ts: `resume`), so the same .txt and WAVs go
 * on. One Room plays the meeting on through every connection: the server hears what one steady page would send. A
 * sentence cut by a drop is finished by the old connection (its line goes to the .txt; no page gets it) and the rest
 * by the new one, so those utterances are not judged.
 */
async function reconnects() {
  const server = await startServer({ model: MODEL });
  try {
    const v = await voices({ people: 3 });
    const minutes = short ? 5 : 20;
    const drops = short ? 12 : 50;
    const m = meeting(v, { minutes: { R: minutes } });
    await warmUp(server, v);
    let rng = 11;
    const rand = () => (rng = (rng * 16807) % 2147483647) / 2147483647;
    const cuts = Array.from({ length: drops }, (_, k) => Math.round(((k + 0.7 + 0.6 * rand()) * m.chunks) / (drops + 1))); // every ~24 s, never two at once
    const room = new Room(m);
    const all = { finals: [], allFinals: [], errors: [], statuses: [], files: [], names: new Set() };
    let name: string | null = null;
    let sentSamples = 0; // per mic, as the page counts it
    let from = 0;
    let mem0: Promise<number> | null = null; // read while the next connections play
    let last: Played | null = null;
    for (const cut of [...cuts, Infinity]) {
      const r = await play(server, m, { room, from, cutAt: cut === Infinity ? Infinity : cut * STEP, probe: false, waitMs: 120000, resume: from ? { name, samples: sentSamples } : null });
      for (const key of ['finals', 'allFinals', 'errors', 'statuses', 'files']) all[key].push(...r[key]);
      for (const f of r.files) all.names.add(f.name);
      name = r.files.find((f) => f.name)?.name ?? name;
      sentSamples += r.sentPerMic[0];
      mem0 ??= settledMemory(server.pid).catch(() => NaN); // awaited after the loop: a failed reading fails the check
      last = r;
      if (cut === Infinity) break;
      from = cut;
      await sleep(500); // the page waits 1.5 s before it reconnects; the old connection's last sentence is finished meanwhile
    }
    await close((last as Played).ws); // the loop ran at least once
    await sleep(1500);
    const mem1 = await settledMemory(server.pid);
    const memBefore = await (mem0 as Promise<number>); // the loop ran at least once
    const txt = txtLines(server.transcripts);
    const txtFiles = fs.readdirSync(server.transcripts).filter((n) => n.endsWith('.txt'));
    const wavs = fs.readdirSync(server.transcripts).filter((n) => n.endsWith('.wav')).map((n) => (fs.statSync(path.join(server.transcripts, n)).size - 44) / 2 / SR);
    const sentSec = sentSamples / SR;
    const cutTimes = cuts.map((c) => c * STEP);
    const items = truth(m).map((u) => ({ ...u, cut: cutTimes.some((c) => c >= u.start - 0.5 && c <= u.end + 1) }));
    // The sentences in a line the old connection finished after a drop are judged on that line in the .txt: no page got
    // it (D2), and it often holds the sentences said before the one the drop cut, too.
    const late = finishedAfterDrop(txt, all.finals, cutTimes);
    const received = lineList(all);
    const j = judge(items.map((u) => ({ ...u, orphan: u.orphan || u.cut })), [...received, ...late]);
    const onPage = (u) => received.some((l) => l.mic === u.home && l.end > u.at[u.home][0] - 0.3 && l.start < u.at[u.home][1] + 0.3);
    const caughtLate = j.utterances.filter((u) => u.judged && u.solo && u.caught && !onPage(u)).length;
    // Everything judged, for tracing a failure (TESTING.md §10).
    fs.writeFileSync(path.join(OUT, 'reconnects.json'), JSON.stringify({ drops: cutTimes, txt, late, lines: j.lines, utterances: j.utterances.map(({ clip, ...u }) => u) }));
    const ok = all.names.size === 1 && txtFiles.length === 1 && !malformed(txt).length && backwards(txt) === 0
      && wavs.length === 2 && wavs.every((s) => Math.abs(s - sentSec) <= 0.2)
      && txt.length >= all.finals.length && txt.length - all.finals.length <= 2 * drops
      && rate(j.all.solo) >= 0.98 && j.all.wrong === 0 && all.errors.length === 0 && mem1 - memBefore <= 30;
    t.check('STRESS-CONN-03', `(D2) the connection drops ${drops} times in a ${minutes}-minute meeting and resumes the transcript: one .txt with the clock going on, WAVs whole, nothing lost, memory flat`, ok,
      `${txtFiles.length} .txt (${all.names.size} name(s)); ${txt.length} lines for ${all.finals.length} received (${txt.length - all.finals.length} finished after a drop), ${backwards(txt)} with an earlier time than the line before, ${malformed(txt).length} malformed; `
      + `WAVs ${wavs.map((s) => p(s, 1)).join(', ')} s for ${p(sentSec, 1)} s sent; solo caught ${pc(j.all.solo.caught, j.all.solo.n)} (${caughtLate} of them only in a line finished after a drop; `
      + `${items.filter((u) => u.cut && !u.orphan).length} cut by a drop, not judged), wrong mic ${j.all.wrong}; ${all.errors.length} errors; memory ${memBefore} → ${mem1} MB`);
  } finally {
    keepLog(server, 'reconnects');
    await server.stop();
  }
}

async function concurrent() {
  const server = await startServer({ model: MODEL });
  try {
    const sets = await Promise.all([0, 1, 2].map((k) => voices({ people: 3, keep: (i) => i % 3 === k })));
    // Each client's sentences, whoever says them: with Ioana every person says the whole set, but FLEURS readings are
    // dealt out among the people (test/meeting.ts), so one person holds only a third of them.
    const bank = sets.map((v) => v.people.flat().filter((c) => !c.short).map((c) => c.text));
    const minutes = short ? 4 : 20;
    const meetings = sets.map((v, k) => meeting(v, { minutes: { R: minutes }, seed: k + 1 }));
    // Each client is compared with its own meeting played alone (#49). Most of the delay p95 is lines said over the
    // other person, which wait for the other mic's sentence (#6): it depends on the script, so a different or shorter
    // meeting is no baseline. Solo lines are the part a shared model's queue can slow down.
    const delays = (m, r) => {
      const of = (ls) => quantile(ls.map((l) => l.sentSec - l.end), 0.95);
      return { all: of(r.finals), solo: of(judge(truth(m), lineList(r)).lines.filter((l) => l.solo)) };
    };
    await warmUp(server, sets[0]);
    const alone: ReturnType<typeof delays>[] = [];
    for (const m of meetings) {
      const r = await play(server, m, { speed: 4, saveAudio: false });
      await close(r.ws);
      alone.push(delays(m, r));
    }
    const runs = await Promise.all(meetings.map((m) => play(server, m, { speed: 4, saveAudio: false })));
    await Promise.all(runs.map((r) => close(r.ws)));
    const foreign = runs.map((r, k) => r.finals.filter((f) => {
      const best = (texts) => Math.max(0, ...texts.map((x) => sharedWords(f.text, x).count));
      const own = best(bank[k]);
      return bank.some((texts, o) => o !== k && best(texts) >= 3 && best(texts) > own);
    }).length);
    const together = runs.map((r, k) => delays(meetings[k], r));
    t.check('STRESS-CONC-01', `three recording clients at once for ${minutes} min: own lines only, each one's delay p95 ≤ 2× its own meeting played alone`,
      foreign.every((n) => n === 0) && together.every((d, k) => d.all <= 2 * alone[k].all),
      `other clients' lines: ${foreign.join(', ')}; delay p95 alone → together: ${together.map((d, k) => `client ${k + 1} ${p(alone[k].all)} → ${p(d.all)} s (solo ${p(alone[k].solo)} → ${p(d.solo)} s)`).join(', ')}`);

    // Two recordings that start within the same second (two tabs, or the desktop app plus a browser tab).
    const c = sets[0].people[0].filter((x) => !x.short);
    const startAt = Math.ceil(Date.now() / 1000) * 1000 + 1500;
    const pair = await Promise.all([0, 1].map((k) => play(server, meetingFrom([{ person: 0, start: 1, clip: c[k] }, { person: 1, start: 2, clip: c[k + 2] }]), { speed: 4, startAt, probe: false })));
    await Promise.all(pair.map((r) => close(r.ws)));
    const paths = (r, kind) => r.files.filter((f) => f.kind === kind).map((f) => f.path);
    const sharedText = paths(pair[0], 'text').filter((x) => paths(pair[1], 'text').includes(x));
    const sharedAudio = paths(pair[0], 'audio').filter((x) => paths(pair[1], 'audio').includes(x));
    t.check('STRESS-CONC-02', 'two recordings starting in the same second get their own .txt and WAV files', !sharedText.length && !sharedAudio.length,
      sharedText.length || sharedAudio.length ? `both write to ${[...sharedText, ...sharedAudio].map((x) => path.basename(x)).join(', ')}` : `${paths(pair[0], 'text').map((x) => path.basename(x))} and ${paths(pair[1], 'text').map((x) => path.basename(x))}`);
  } finally {
    await server.stop();
  }
}

async function tuning() {
  const server = await startServer({ model: MODEL });
  try {
    const v = await voices({ people: 3 });
    const m = meeting(v, { minutes: { R: short ? 10 : 30 } });
    const changes = short ? 100 : 500;
    const from = Math.round((0.25 * m.length) / STEP);
    const to = Math.round((0.95 * m.length) / STEP);
    const every = Math.max(1, Math.floor((to - from) / changes));
    let rng = 3;
    const rand = () => (rng = (rng * 16807) % 2147483647) / 2147483647;
    const expected: Record<string, number> = {};
    let sent = 0;
    let toggles = 0;
    let mem0: Promise<number> | null = null; // read by onChunk below, while the meeting plays on
    const r = await play(server, m, {
      async onChunk(i, res, ws) {
        if (i === from) mem0 = settledMemory(server.pid).catch(() => NaN); // awaited after the meeting: a failed reading fails the check
        if (i < from || i >= to || (i - from) % every || sent >= changes) return;
        const keys = Object.keys(TUNING).filter(() => rand() < 0.4);
        const values = Object.fromEntries((keys.length ? keys : ['vadThreshold']).map((k) => [k, TUNING[k].min + rand() * (TUNING[k].max - TUNING[k].min)]));
        Object.assign(expected, sanitizeTuning(values));
        ws.send(JSON.stringify({ type: 'tuning', values }));
        sent++;
        // Steady live text (#26) off and on again every tenth change, as a box in the page would be.
        if (sent % 10 === 0) ws.send(JSON.stringify({ type: 'options', steadyLive: (sent / 10) % 2 === 0 })), toggles++;
      },
    });
    await close(r.ws);
    await sleep(1500);
    const mem1 = await settledMemory(server.pid);
    const memBefore = await (mem0 as Promise<number> | null); // null only if the meeting never reached `from`
    let saved: Record<string, number> | null = null;
    try {
      saved = JSON.parse(fs.readFileSync(server.settingsFile, 'utf8')).tuning;
    } catch {
      // not valid JSON: reported below
    }
    const last = r.tuning.at(-1)?.values ?? {};
    const applied = Object.entries(expected).every(([k, x]) => last[k] === x && saved?.[k] === x);
    const late = r.finals.filter((f) => f.end > 0.8 * m.length).length;
    t.check('STRESS-TUNE-01', `${sent} setting changes and ${toggles} Steady live text toggles during a meeting: memory flat, the last values applied and saved`, memBefore !== null && mem1 - memBefore <= 30 && applied && saved !== null && late > 0,
      `memory ${memBefore} → ${mem1} MB; last values ${applied ? 'applied and saved' : `differ: sent ${JSON.stringify(expected)}, server ${JSON.stringify(last)}, file ${JSON.stringify(saved)}`}; ${late} lines in the last fifth`);
  } finally {
    await server.stop();
  }
}

async function disk() {
  const v = await voices({ people: 3 });
  if (process.platform !== 'darwin') t.skip('STRESS-DISK-01', 'Save audio on a disk that fills up', 'needs hdiutil (macOS)');
  else {
    const dir = scratch('disk');
    const mnt = path.join(dir, 'mnt');
    fs.mkdirSync(mnt);
    execFileSync('hdiutil', ['create', '-size', '20m', '-fs', 'HFS+', '-volname', 'LTSTRESS', '-o', path.join(dir, 'disk')], { stdio: 'pipe' });
    execFileSync('hdiutil', ['attach', path.join(dir, 'disk.dmg'), '-nobrowse', '-mountpoint', mnt], { stdio: 'pipe' });
    const server = await startServer({ model: MODEL, env: { TRANSCRIPTS_DIR: path.join(mnt, 'transcripts') } });
    try {
      const m = meeting(v, { minutes: { R: 12 } });
      const r = await play(server, m, { saveAudio: true });
      const up = alive(server.pid);
      if (!r.closed) await close(r.ws);
      const after = r.finals.filter((f) => f.start > 0.75 * m.length).length;
      const audioErrors = r.errors.filter((e) => /Could not save audio/.test(e.message)).length;
      const textErrors = r.errors.filter((e) => /Could not save transcript/.test(e.message)).length;
      await sleep(500);
      const folder = path.join(mnt, 'transcripts');
      const texts = fs.existsSync(folder) ? fs.readdirSync(folder).filter((f) => f.endsWith('.txt')).map((f) => fs.readFileSync(path.join(folder, f), 'utf8')) : [];
      const whole = texts.every((s) => !s || s.endsWith('\n')); // #19: a line that does not fit is cut off again
      const crash = up ? '' : `; the server exited: ${server.log().split('\n').filter((l) => /ENOSPC|Error:|^\s+at /.test(l)).slice(0, 2).join(' / ').slice(0, 200)}`;
      t.check('STRESS-DISK-01', 'Save audio on a disk that fills up: the server keeps transcribing; one "Could not save audio", at most one "Could not save transcript"; the .txt ends on a whole line',
        up && after >= 3 && audioErrors === 1 && textErrors <= 1 && whole,
        `alive ${up}; ${after} lines after the disk filled; ${audioErrors} "Could not save audio" and ${textErrors} "Could not save transcript" errors, ${r.errors.length} in all; the .txt ${whole ? 'ends on a whole line' : 'ends mid-line'}; `
        + `server memory ${r.memory[0]?.mb ?? '—'} → ${r.memory.at(-1)?.mb ?? '—'} MB (lines without room wait in memory, #19)${crash}`);
    } finally {
      keepLog(server, 'disk');
      await server.stop();
      try {
        execFileSync('hdiutil', ['detach', mnt, '-force'], { stdio: 'pipe' });
      } catch {
        // already detached
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  // Windows deletes no folder whose files a process holds open: the person cannot do this there.
  if (WINDOWS) return t.skip('STRESS-DISK-02', 'the transcripts folder disappears mid-meeting', 'Windows deletes no folder whose files are open');
  const server = await startServer({ model: MODEL });
  try {
    const m = meeting(v, { minutes: { R: 6 } });
    const gone = Math.round(120 / STEP);
    const r = await play(server, m, { onChunk: (i) => i === gone && fs.rmSync(server.transcripts, { recursive: true, force: true }) });
    const up = alive(server.pid);
    if (!r.closed) await close(r.ws);
    const after = r.finals.filter((f) => f.start > 150).length;
    t.check('STRESS-DISK-02', 'the transcripts folder disappears mid-meeting: lines keep coming, the page gets an error', up && after >= 3 && r.errors.some((e) => /Could not save/.test(e.message)),
      `alive ${up}; ${after} lines after; errors: ${[...new Set(r.errors.map((e) => e.message.split(':')[0]))].join(', ') || 'none'}`);
  } finally {
    await server.stop();
  }
}

// ---------- ENG: the model's own process dies, the model is switched ----------

async function engines() {
  const v = await voices({ people: 3 });
  // Every engine that runs as a process of its own: whisper-server, Python (NeMo) and Apple's speech helper (macOS).
  const sidecars = ['whisper-large-v3-turbo', 'jackrabbit-110m-ro', 'apple-dictation'].filter(usable);
  if (!sidecars.length) t.skip('STRESS-ENG-01', 'the model process killed three times', 'no Whisper, NeMo or Apple dictation model installed');
  for (const id of sidecars) {
    const server = await startServer({ model: id, timeoutMs: 900000 });
    try {
      const m = meeting(v, { minutes: { R: 20 } });
      const killAt = [4, 9, 14].map((min) => Math.round((min * 60) / STEP));
      const kills: number[] = [];
      const r = await play(server, m, {
        speed: 2,
        waitMs: 900000,
        onChunk(i) {
          if (!killAt.includes(i)) return;
          const pid = engineProcess(server.pid);
          if (pid) process.kill(pid, 'SIGKILL'), kills.push(Date.now());
        },
      });
      await close(r.ws);
      await sleep(1500);
      const txt = txtLines(server.transcripts); // the .txt waits for every earlier sentence (#7): a failed one must not stall it
      const back = kills.map((k) => (r.statuses.find((s) => s.wall > k && s.state === 'ready')?.wall ?? Infinity) - k);
      const j = judge(truth(m), lineList(r));
      t.check('STRESS-ENG-01', `${id}: the model process killed 3 times, back within 30 s, no sentence lost, every line in the .txt`,
        kills.length === 3 && back.every((ms) => ms <= 30000) && r.errors.length === 0 && rate(j.all.solo) >= 0.98 && txt.length === r.finals.length,
        `${kills.length} kills; back after ${back.map((ms) => p(ms / 1000, 1)).join(', ')} s; ${r.errors.length} sentences failed (${r.errors[0]?.message ?? ''}); solo caught ${pc(j.all.solo.caught, j.all.solo.n)}; ${txt.length} .txt lines for ${r.finals.length} finals`);
    } finally {
      await server.stop();
    }
  }
  if (sidecars.length) {
    const server = await startServer({ model: sidecars[0], timeoutMs: 900000 });
    try {
      const killed = new Set();
      let gaveUpAt = null as number | null; // set by the killer below
      const killer = (async () => {
        await sleep(30000);
        for (let k = 0; k < 4; k++) {
          let pid: number | null = null;
          for (let t0 = Date.now(); !pid && Date.now() - t0 < 30000; await sleep(200)) pid = engineProcess(server.pid, killed);
          if (!pid) break;
          await sleep(2000);
          process.kill(pid, 'SIGKILL');
          killed.add(pid);
        }
        gaveUpAt = Date.now();
      })();
      const r = await play(server, meeting(v, { minutes: { R: 5 } }), { speed: 1, waitMs: 60000 });
      await killer;
      const gaveUp = gaveUpAt as number; // the killer set it
      await close(r.ws);
      const errorAfter = r.statuses.filter((s) => s.wall >= gaveUp - 5000).some((s) => s.state === 'error');
      const back = r.statuses.some((s) => s.wall > gaveUp && s.state === 'ready');
      t.check('STRESS-ENG-02', `(D4) ${sidecars[0]} killed ${killed.size} times within a minute: the error is shown, then transcription comes back on its own`, killed.size === 4 && errorAfter && back,
        `${killed.size} kills; error shown ${errorAfter}; ${back ? 'came back' : `still not working ${p((Date.now() - gaveUp) / 1000, 0)} s later`}`);
    } finally {
      await server.stop();
    }
  } else t.skip('STRESS-ENG-02', 'the model process killed four times within a minute', 'no Whisper or NeMo model installed');

  // One model per engine, each loaded and unloaded in turn: in-process (transcribe.cpp), a Python process (NeMo),
  // whisper-server, sherpa-onnx in-process on the CPU (Parakeet Redux, #60), an LLM decoder on transcribe.cpp that takes
  // no previous text (Qwen3-ASR 0.6B: a sentence sent again after a switch gets no prompt either, b2f23fe) and Apple's
  // speech helper, with the tier's model between them. The memory is the server's and its model processes' together,
  // so a model process left behind, or an in-process model not given back, would show. A switch every 3 minutes.
  const plan = ['canary-1b-v2', 'jackrabbit-110m-ro', MODEL, 'whisper-large-v3-turbo', 'parakeet-redux', 'qwen3-asr-0.6b', 'apple-dictation', MODEL].filter((id) => usable(id));
  const server = await startServer({ model: MODEL });
  try {
    const m = meeting(v, { minutes: { R: 3 * (plan.length + 1) + 2 } });
    const at = plan.map((_, k) => Math.round((3 * (k + 1) * 60) / STEP));
    let mem0 = null as number | null; // set by onChunk below
    const r = await play(server, m, {
      speed: 2,
      waitMs: 900000,
      onChunk(i, res, ws) {
        if (i === at[0] - 50) mem0 = familyRss(server.pid);
        const k = at.indexOf(i);
        if (k >= 0 && plan[k]) ws.send(JSON.stringify({ type: 'select', id: plan[k] }));
      },
    });
    await sleep(10000); // a model process switched away from has exited by now
    const mem1 = familyRss(server.pid);
    const left = family(server.pid).filter((x) => x.pid !== server.pid).length;
    await close(r.ws);
    await sleep(1500);
    const txt = txtLines(server.transcripts);
    const j = judge(truth(m), lineList(r));
    // Which switch each failed sentence came after, and its error (#45).
    const failed = r.errors.map((e) => {
      const k = at.findLastIndex((i) => i * STEP <= e.sentSec);
      return `${e.message} (at ${p(e.sentSec / 60, 1)} min, ${k < 0 ? 'before the first switch' : `after the switch to ${plan[k]}`})`;
    });
    t.check('STRESS-ENG-03', `model switched ${plan.length} times during a meeting: no line lost, every line in the .txt, the memory of the server and its model processes back`,
      r.errors.length === 0 && rate(j.all.solo) >= 0.98 && txt.length === r.finals.length && mem1 - (mem0 as number) <= 100 && left === 0,
      `${[MODEL, ...plan].join(' → ')}; ${r.errors.length} failed${failed.length ? ` (${failed.join('; ')})` : ''}; solo caught ${pc(j.all.solo.caught, j.all.solo.n)}; ${txt.length} .txt lines for ${r.finals.length} finals; `
      + `memory (server + model processes) ${mem0} → ${mem1} MB; ${left} model process(es) left running`);
  } finally {
    await server.stop();
  }

  // STRESS-ENG-04 (#102): ENG-03's memory, model by model and switch by switch. test/switch-memory.ts drives the real
  // transcriber in a process of its own: Parakeet Redux (sherpa-onnx, its own process) and Qwen3-ASR 0.6B (transcribe.cpp
  // in-process, an audio-LLM) each loaded 4 times with the tier's model between, 6 FLEURS readings on each. After every
  // unload the process's memory as it is (no forced GC: as the server lives): before the fix +2.5 GB after the second
  // Redux (its recognizer waited for a GC), +786 MB once collected, +126 MB at the end.
  const tried = ['parakeet-redux', 'qwen3-asr-0.6b'].filter((id) => usable(id));
  if (!tried.length || !usable(MODEL)) t.skip('STRESS-ENG-04', 'the in-process models\' memory back after each switch', 'neither Parakeet Redux nor Qwen3-ASR 0.6B is installed');
  else {
    const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'switch-memory.ts');
    const { stdout } = await run(process.execPath, ['--expose-gc', script, '--base', MODEL, '--models', tried.join(','), '--cycles', '4', '--sentences', '6', '--json'], { timeout: 1800000, maxBuffer: 1 << 26 });
    const data = JSON.parse(stdout.match(/^switch-memory-json (.*)$/m)?.[1] ?? '{"rows":[]}') as { rows: { step: string; rss: number; footprint: number | null; models: number }[] };
    const mem = (r: { rss: number; footprint: number | null }) => r.footprint ?? r.rss; // the footprint on macOS, as the tier reads it
    const [start] = data.rows;
    const after = data.rows.filter((r) => r.step.endsWith(': as it is'));
    const over = after.map((r) => mem(r) - mem(start as (typeof data.rows)[number]));
    const end = data.rows.at(-1);
    t.check('STRESS-ENG-04', `${tried.join(' and ')} loaded and unloaded 4 times each beside ${MODEL}: after every unload the memory is back within ${SWITCH_MB} MB of the start, no model process is left`,
      Boolean(start) && after.length === 4 * tried.length && Math.max(...over) <= SWITCH_MB && after.every((r) => r.models === 0) && end?.models === 0,
      `start ${start ? mem(start) : '?'} MB; after each unload ${after.map((r, k) => `${r.step.replace('back after ', '').replace(': as it is', '')} ${(over[k] as number) >= 0 ? '+' : ''}${over[k]}`).join(', ')} MB; model processes after the unloads ${after.map((r) => r.models).join('')}, at the end ${end?.models ?? '?'}`);
  }
}

// ---------- PERMIC: each mic its own settings (per-mic profiles), changed throughout a meeting ----------

/**
 * STRESS-PERMIC-01. Profiles made, changed, renamed, assigned to a mic or taken off it and deleted, and the mode
 * switched, at random through a meeting, as someone trying settings in the page would. Each mic's threshold differs,
 * so the detector pool keeps spares per threshold and must let go of the ones no mic wants. The client keeps what the
 * server should end with and compares: the last micSettings, profiles.json and the settings file.
 */
async function perMicSettings() {
  const server = await startServer({ model: MODEL });
  try {
    const v = await voices({ people: 3 });
    const m = meeting(v, { minutes: { R: short ? 10 : 30 } });
    const changes = short ? 100 : 500;
    const from = Math.round((0.25 * m.length) / STEP);
    const to = Math.round((0.95 * m.length) / STEP);
    const every = Math.max(1, Math.floor((to - from) / changes));
    let rng = 5;
    const rand = () => (rng = (rng * 16807) % 2147483647) / 2147483647;
    const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
    const randomTuning = () => {
      const keys = MIC_TUNING_KEYS.filter(() => rand() < 0.5);
      return Object.fromEntries((keys.length ? keys : ['vadThreshold' as const]).map((k) => [k, TUNING[k].min + rand() * (TUNING[k].max - TUNING[k].min)]));
    };
    // What the server should end with: the profiles it has confirmed (by the answers' refs), the mode, each mic's profile.
    const want = new Map<string, { name: string, tuning: Record<string, number> }>();
    const pending = new Map<string, { name: string, tuning: Record<string, number> }>(); // ref -> a profile not confirmed yet
    let mode = 'shared';
    const assign: (string | null)[] = [null, null];
    let names = 0;
    let sent = 0;
    let room: Record<string, number> | null = null;
    let mem0: Promise<number> | null = null;
    const send = (ws: WebSocket, msg: object) => {
      ws.send(JSON.stringify(msg));
      sent++;
    };
    const r = await play(server, m, {
      async onChunk(i, res, ws) {
        // Profiles the server made since the last chunk: known by id from now on.
        for (const a of res.profileAnswers.splice(0)) {
          if (a.type === 'profileDone' && a.action === 'create' && pending.has(a.ref)) want.set(a.id, pending.get(a.ref) as { name: string, tuning: Record<string, number> });
          else if (a.type === 'profileRefused') res.errors.push({ message: `profile change refused: ${a.code} ${a.message}`, sentSec: res.sentSec });
          pending.delete(a.ref);
        }
        if (i === from) {
          mem0 = settledMemory(server.pid).catch(() => NaN);
          room = Object.fromEntries(MIC_TUNING_KEYS.map((k) => [k, res.tuning[0].values[k]]));
        }
        if (i < from || i >= to || (i - from) % every || sent >= changes) return;
        const ids = [...want.keys()];
        const roll = rand();
        if (!ids.length || (roll < 0.2 && want.size + pending.size < 8)) {
          const name = `Profil ${++names}`;
          const tuning = randomTuning();
          const ref = `c${names}`;
          pending.set(ref, { name, tuning: sanitizeMicTuning(tuning, room as any) });
          send(ws, { type: 'createProfile', name, tuning, ref });
        } else if (roll < 0.5) {
          const id = pick(ids);
          const tuning = randomTuning();
          const p = want.get(id) as { name: string, tuning: Record<string, number> };
          p.tuning = sanitizeMicTuning(tuning, p.tuning as any);
          send(ws, { type: 'updateProfile', id, tuning });
        } else if (roll < 0.6) {
          const id = pick(ids);
          const name = `Profil ${++names}`;
          (want.get(id) as { name: string }).name = name;
          send(ws, { type: 'updateProfile', id, name });
        } else if (roll < 0.85) {
          const mic = rand() < 0.5 ? 0 : 1;
          assign[mic] = rand() < 0.2 ? null : pick(ids);
          if (mode !== 'perMic') send(ws, { type: 'micMode', mode: (mode = 'perMic') });
          send(ws, { type: 'assign', mic, profile: assign[mic] });
        } else if (roll < 0.95) {
          send(ws, { type: 'micMode', mode: (mode = mode === 'perMic' ? 'shared' : 'perMic') });
        } else if (ids.length > 1) {
          const id = pick(ids);
          want.delete(id);
          for (let k = 0; k < assign.length; k++) if (assign[k] === id) assign[k] = null;
          send(ws, { type: 'deleteProfile', id });
        }
      },
    });
    await close(r.ws);
    await sleep(1500);
    const mem1 = await settledMemory(server.pid);
    const memBefore = await (mem0 as Promise<number> | null);
    for (const a of r.profileAnswers) if (a.type === 'profileDone' && a.action === 'create' && pending.has(a.ref)) want.set(a.id, pending.get(a.ref) as { name: string, tuning: Record<string, number> });
    const read = (file: string) => {
      try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        return null;
      }
    };
    const last = r.micSettings;
    const onDisk = read(server.profilesFile);
    const settings = read(server.settingsFile);
    const same = (list: any[] | undefined) => Boolean(list) && list?.length === want.size
      && (list as any[]).every((p) => want.get(p.id)?.name === p.name && MIC_TUNING_KEYS.every((k) => want.get(p.id)?.tuning[k] === p.tuning[k]));
    const ends = Boolean(last) && last.mode === mode && assign.every((id, mic) => last.assign[mic] === id) && same(last.profiles);
    const saved = same(onDisk?.profiles) && settings?.micMode === mode && assign.every((id, mic) => settings?.micProfiles?.[mic] === id);
    const late = r.finals.filter((f) => f.end > 0.8 * m.length).length;
    t.check('STRESS-PERMIC-01', `${sent} per-mic changes during a meeting (profiles made, changed, renamed, assigned, deleted; the mode switched): memory flat, no error, the server ends where the changes say, and it is saved`,
      memBefore !== null && mem1 - memBefore <= 30 && r.errors.length === 0 && ends && saved && late > 0,
      `memory ${memBefore} → ${mem1} MB; ${r.errors.length} errors${r.errors.length ? ` (${r.errors.slice(0, 3).map((e) => e.message).join('; ')})` : ''}; ${want.size} profiles, mode ${mode}, mics ${JSON.stringify(assign)}: `
      + `server ${ends ? 'the same' : JSON.stringify({ mode: last?.mode, assign: last?.assign, profiles: last?.profiles?.length })}, files ${saved ? 'the same' : JSON.stringify({ profiles: onDisk?.profiles?.length, micMode: settings?.micMode, micProfiles: settings?.micProfiles })}; ${late} lines in the last fifth`);
  } finally {
    await server.stop();
  }
}

/**
 * Local models downloaded here other than the tier's, for a mic of its own: --mic-models a,b, or the recommended ones
 * first. Never the cloud model (TESTING.md §2 rule 9).
 */
const micModels = (): string[] => (option('--mic-models', null)?.split(',') ?? MODELS
  .filter((m) => !m.cloud && m.id !== MODEL)
  .sort((a, b) => Number(b.tier === 'recommended') - Number(a.tier === 'recommended'))
  .map((m) => m.id)).filter((id) => id !== MODEL && usable(id) && !MODELS.find((m) => m.id === id)?.cloud);

/** A second connection that changes the per-mic settings as the page would, and sees the server's answers. */
async function control(server: TestServer) {
  const ws = new WebSocket(server.ws(''));
  const msgs: any[] = [];
  ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
  await new Promise((resolve, reject) => (ws.once('open', resolve), ws.once('error', reject)));
  const last = (type: string) => msgs.filter((m) => m.type === type).at(-1);
  const until = async (cond: () => unknown, ms: number) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (cond()) return true;
    return false;
  };
  const send = (msg: object) => ws.send(JSON.stringify(msg));
  let refs = 0;
  /** A new profile on the room's settings with `model` (null: the room's); resolves with its id. */
  const profile = async (name: string, model: string | null) => {
    const ref = `p${++refs}`;
    send({ type: 'createProfile', name, model, ref });
    await until(() => msgs.some((m) => m.ref === ref), 10000);
    const answer = msgs.find((m) => m.ref === ref);
    if (answer?.type !== 'profileDone') throw new Error(`profile ${name} not made: ${answer?.message ?? 'no answer'}`);
    return answer.id as string;
  };
  return { ws, msgs, last, until, send, profile };
}

/**
 * STRESS-PERMIC-02/03. A meeting at 2× with each mic on its own model: Mic 1 on the tier's model (the room's), Mic 2 on a
 * second local model, both loaded before it starts. The two share the computer (and its GPU) for the whole meeting.
 */
async function twoModels() {
  const second = micModels()[0];
  if (!second) {
    for (const id of ['STRESS-PERMIC-02', 'STRESS-PERMIC-03']) t.skip(id, 'a meeting with each mic on its own model', `no second local model is downloaded (the tier's is ${MODEL})`);
    return;
  }
  const server = await startServer({ model: MODEL, timeoutMs: 900000 });
  try {
    const v = await voicesFor(server);
    const c = await control(server);
    const id = await c.profile(`Mic 2 on ${second}`, second);
    c.send({ type: 'micMode', mode: 'perMic' });
    c.send({ type: 'assign', mic: 1, profile: id });
    await c.until(() => c.last('micModels')?.mics[1].model === second && c.last('micModels').mics[1].state !== 'loading', 900000);
    const start = c.last('micModels');
    if (start?.mics[1].state !== 'ready') {
      for (const tid of ['STRESS-PERMIC-02', 'STRESS-PERMIC-03']) t.check(tid, `a meeting with Mic 2 on ${second}`, false, `Mic 2's model did not load: ${start?.mics[1].message}`);
      return;
    }
    await warmUp(server, v);
    const m = meeting(v, { minutes: { R: short ? 10 : 30 } });
    const length = m.toSession(m.length);
    const mem0 = await settledMemory(server.pid);
    const r = await play(server, m, { speed: 2, saveAudio: false, waitMs: 1800000 });
    await close(r.ws);
    await sleep(1500);
    const mem1 = await settledMemory(server.pid);
    const end = c.last('micModels');
    c.ws.close();
    const j = judge(truth(m), lineList(r));
    const wrote = [0, 1].map((mic) => [...new Set(r.finals.filter((f) => f.mic === mic).map((f) => f.model))].join('+') || '—');
    const attribution = j.all.wrong + j.all.both <= Math.max(1, 0.01 * j.all.lines);
    const caught = rate(j.all.solo) >= 0.98 && rate(j.all.overlapped) >= 0.9;
    const twoLocal = start.loaded.join() === `${MODEL},${second}` && Boolean(start.warning); // two local models: the page is warned
    t.check('STRESS-PERMIC-02', `a ${Math.round(length / 60)}-min meeting at 2×, Mic 2 on its own model (${second}): both loaded and the page warned, each mic's lines from its own model, on the right mic, nothing lost, no phantom lines`,
      twoLocal && wrote[0] === MODEL && wrote[1] === second && attribution && caught && j.all.phantom === 0 && r.errors.length === 0,
      `loaded ${start.loaded.join(' + ')}, warning: ${start.warning ?? 'none'}; models: mic1 ${wrote[0]}, mic2 ${wrote[1]}; ${j.all.lines} lines, ${j.all.wrong} wrong mic, ${j.all.both} on both, ${j.all.phantom} phantom; solo caught ${pc(j.all.solo.caught, j.all.solo.n)}, overlapped ${pc(j.all.overlapped.caught, j.all.overlapped.n)}; ${r.errors.length} errors`);
    // Keeping up, per mic, as STRESS-CAP-01 judges one model: the median delay at the end no more than 2 s above the
    // start, each model busy at most 80 % of the time, every sentence finished, never "behind".
    const span = Math.min(300, length / 3);
    const delays = (mic: number, from: number, to: number) => r.finals.filter((f) => f.mic === mic && f.end >= from && f.end < to).map((f) => f.sentSec - f.end);
    const perMic = [0, 1].map((mic) => {
      const first = quantile(delays(mic, 0, span), 0.5);
      const last = quantile(delays(mic, length - span, Infinity), 0.5);
      const busy = r.finals.filter((f) => f.mic === mic).reduce((sum, f) => sum + (f.ms ?? 0), 0) / 1000 / r.wallSec;
      return { first, last, busy, ok: last <= first + 2 && busy <= 0.8 };
    });
    const keptUp = perMic.every((x) => x.ok) && r.missingFinals === 0 && !r.behind.some((b) => b.seconds > 0);
    const heat = heatIn(r.heat, 0, Infinity);
    const memOk = mem1 - mem0 <= 100;
    const devs = [start, end].map((x) => x?.mics.map((mm: any) => mm.device ?? '—').join(' / '));
    t.check('STRESS-PERMIC-03', 'two models at once keep up and stay in memory: each mic\'s median delay at the end ≤ its start + 2 s, each model busy ≤ 80 %, nothing unfinished, never behind; the server\'s memory ≤ +100 MB over the meeting',
      keptUp && memOk,
      perMic.map((x, mic) => `mic ${mic + 1}: median delay ${p(x.first, 1)} → ${p(x.last, 1)} s, busy ${(x.busy * 100).toFixed(0)} %`).join('; ')
      + `; ${r.missingFinals} unfinished; behind ${r.behind.length ? Math.max(...r.behind.map((b) => b.seconds)) : 0} s; memory ${mem0} → ${mem1} MB; loaded ${start.loaded.join(' + ')} (about ${start.needMb} MB of ${start.totalMb}); warning: ${start.warning ?? 'none'}; devices ${devs[0]} → ${devs[1]}${heatWords(heat)}`,
      { known: !keptUp && memOk && heavy(heat) });
  } finally {
    await server.stop();
  }
}

/**
 * STRESS-PERMIC-04. Mic 2's model changed every 2 minutes of a meeting at 2×: to a second model, back to the room's,
 * to a third (or the second again), and so on, as someone trying models would. Each change loads a model or lets one
 * go once its sentences are done. Then the same settings for all mics: only the room's model is left.
 */
async function micModelSwitches() {
  const plan = micModels().slice(0, 2);
  if (!plan.length) {
    t.skip('STRESS-PERMIC-04', 'Mic 2\'s model changed during a meeting', `no second local model is downloaded (the tier's is ${MODEL})`);
    return;
  }
  const server = await startServer({ model: MODEL, timeoutMs: 900000 });
  try {
    const v = await voicesFor(server);
    const c = await control(server);
    const ids = new Map<string | null, string>();
    for (const model of [...plan, null]) ids.set(model, await c.profile(`Mic 2 on ${model ?? 'the room\'s model'}`, model));
    c.send({ type: 'micMode', mode: 'perMic' });
    c.send({ type: 'assign', mic: 1, profile: ids.get(null) });
    await warmUp(server, v);
    const switches = short ? 3 : 7;
    const order = Array.from({ length: switches }, (_, k) => (k % 2 ? null : plan[(k / 2) % plan.length]));
    const m = meeting(v, { minutes: { R: 2 * (switches + 1) } });
    const at = order.map((_, k) => Math.round((120 * (k + 1)) / STEP));
    let mem0 = null as number | null;
    const r = await play(server, m, {
      speed: 2,
      waitMs: 1800000,
      onChunk(i) {
        if (i === at[0] - 50) mem0 = familyRss(server.pid);
        const k = at.indexOf(i);
        if (k >= 0) c.send({ type: 'assign', mic: 1, profile: ids.get(order[k]) });
      },
    });
    await close(r.ws);
    c.send({ type: 'micMode', mode: 'shared' });
    const unloaded = await c.until(() => c.last('micModels')?.mics[1].model === MODEL && c.last('micModels').loaded.join() === MODEL, 120000); // after the switch, not before it
    await sleep(10000); // a model process let go of has exited by now
    const mem1 = familyRss(server.pid);
    const left = family(server.pid).filter((x) => x.pid !== server.pid).length;
    c.ws.close();
    await sleep(1500);
    const txt = txtLines(server.transcripts);
    const j = judge(truth(m), lineList(r));
    const onMic2 = new Set(r.finals.filter((f) => f.mic === 1).map((f) => f.model));
    const used = [...new Set(order.map((x) => x ?? MODEL))];
    t.check('STRESS-PERMIC-04', `Mic 2's model changed ${switches} times during a meeting (${[MODEL, ...order.map((x) => x ?? MODEL)].join(' → ')}): no line lost, every line in the .txt, Mic 1 always on the room's model, each of Mic 2's models wrote; afterwards only the room's model loaded and the memory of the server and its model processes back`,
      r.errors.length === 0 && rate(j.all.solo) >= 0.98 && txt.length === r.finals.length && r.finals.filter((f) => f.mic === 0).every((f) => f.model === MODEL)
        && used.every((x) => onMic2.has(x)) && unloaded && mem1 - (mem0 as number) <= 100 && left === 0,
      `${r.errors.length} errors${r.errors.length ? ` (${r.errors.slice(0, 2).map((e) => e.message).join('; ')})` : ''}; solo caught ${pc(j.all.solo.caught, j.all.solo.n)}; ${txt.length} .txt lines for ${r.finals.length} finals; Mic 2 wrote with ${[...onMic2].join(', ')}; `
      + `after: ${c.last('micModels')?.loaded.join(' + ')} loaded; memory (server + model processes) ${mem0} → ${mem1} MB; ${left} model process(es) left running`);
  } finally {
    await server.stop();
  }
}

// ---------- CAL: a speaker's calibration recordings, saved while the server also serves meetings (#83) ----------

/**
 * STRESS-CAL-01: the reading screens' save (POST /calibrate/recording) at its largest, again and again: 10 recordings of
 * the 8-minute limit (~31 MB of Float32 each) one after another, then 3 at once, between two meetings, and one tried
 * during the second meeting (refused: a meeting records). Each is held whole in memory while it is checked and written.
 */
async function calibration() {
  const server = await startServer({ model: MODEL });
  let prober: ReturnType<typeof setInterval> | undefined; // stopped in finally: a group that throws must still end
  try {
    const v = await voices({ people: 3 });
    await warmUp(server, v);
    const seconds = 479; // just under the limit (MAX_SECONDS, lib/calibration-script.ts)
    const audio = new Float32Array(seconds * SR);
    for (let i = 0; i < audio.length; i++) audio[i] = 0.01 * Math.sin(i / 7) + 0.002 * ((i * 7919) % 13 - 6); // any sound will do
    const marks = [{ id: 'S', start: 0, end: 10 }, { id: 'R1', start: 10, end: 13 }, { id: 'F', start: 400, end: seconds - 1 }];
    // A request that fails comes back as status 0 with its error, so the check reports it instead of the group stopping.
    const save = (name: string, body: Float32Array = audio) => fetch(`${server.url}/calibrate/recording?name=${name}`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Marks': JSON.stringify(marks), Origin: server.url }, body,
    }).then(async (res) => ({ status: res.status, body: await res.json().catch(() => ({})) as any }), (err) => ({ status: 0, body: { error: String(err?.cause?.code ?? err?.message ?? err) } }));
    let slowest = 0;
    prober = setInterval(async () => {
      const t0 = Date.now();
      try {
        await (await fetch(`${server.url}/`)).text();
        slowest = Math.max(slowest, Date.now() - t0);
      } catch {
        slowest = Infinity;
      }
    }, 500);
    const first = await play(server, meeting(v, { minutes: { R: 3 } }), { speed: 4, saveAudio: false });
    await close(first.ws);
    await sleep(2000);
    const mem0 = await settledMemory(server.pid);
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) statuses.push((await save(`One${i}`)).status);
    statuses.push(...(await Promise.all(['A', 'B', 'C'].map((x) => save(`Together${x}`)))).map((x) => x.status));
    const saved = statuses.filter((x) => x === 200).length;
    // The second meeting, with a whole recording sent a minute into it. The server answers 409 once the body is in
    // (server.ts, receiveRecording): before, it answered and closed the connection under the upload, and Node's fetch
    // got a reset instead of the answer 7 times in 15 on the Mac (2026-12-18), so this sent half a second only.
    let during: { status: number, body: any } | null = null;
    const second = await play(server, meeting(v, { minutes: { R: 3 } }), {
      speed: 2,
      saveAudio: false,
      async onChunk(i) {
        if (i === Math.round(60 / STEP)) during = await save('During');
      },
    });
    await close(second.ws);
    clearInterval(prober);
    await sleep(3000);
    const mem1 = await settledMemory(server.pid);
    const files = fs.existsSync(server.calibration) ? fs.readdirSync(server.calibration) : [];
    const wavs = files.filter((f) => f.endsWith('.wav'));
    const whole = wavs.filter((f) => fs.statSync(path.join(server.calibration, f)).size === 44 + audio.length * 2);
    const refused = (during as { status: number, body: any } | null);
    t.check('STRESS-CAL-01', 'calibration recordings of the 8-minute limit saved 10 in a row and 3 at once between meetings: every one whole, one (as large) during a meeting refused with its answer, memory back, the server answering',
      saved === 13 && whole.length === 13 && wavs.length === 13 && refused?.status === 409 && mem1 - mem0 <= 30 && slowest <= 500 && second.finals.length > 0,
      `${saved} of 13 saved (${statuses.join(', ')}); ${whole.length} of ${wavs.length} WAVs whole (${(audio.length / SR / 60).toFixed(1)} min each); during the meeting ${refused?.status ?? 'not tried'} ${refused?.body?.error ?? ''}; `
      + `memory ${mem0} → ${mem1} MB; slowest page request ${slowest} ms; the second meeting ${second.finals.length} lines`);
  } finally {
    clearInterval(prober);
    keepLog(server, 'calibration');
    await server.stop();
  }
}

/**
 * STRESS-CAL-02: the calibration's analysis (POST /calibrate, step 5 of the per-mic plan) again and again on the room's
 * local model: one to warm up, 6 cancelled at different steps (the request closed, as the page's Cancel does) with the
 * next one sent 0.1 s later, one stopped by a meeting that starts while it runs, then 3 whole ones (1 with --short). Each
 * holds the recording, its own detector sessions and the model's work: memory must come back, the cancelled ones must
 * not change what the whole ones find, pages must still be served, and the meeting must be transcribed.
 */
async function calibrationAnalysis() {
  const server = await startServer({ model: MODEL });
  let prober: ReturnType<typeof setInterval> | undefined;
  try {
    const v = await voices({ people: 3 });
    await warmUp(server, v);
    const take = calibrationTake();
    const body = Buffer.from(take.samples.buffer, take.samples.byteOffset, take.samples.byteLength);
    type Analysis = { status: number; lines: any[]; ms: number; error: string };
    /** POST /calibrate over a raw request (closed at once on cancel, as a page's is), closed after the line `cancelAt` picks. */
    const analyse = (cancelAt: ((line: any) => boolean) | null = null) => new Promise<Analysis>((resolve) => {
      const t0 = Date.now();
      const lines: any[] = [];
      let error = '';
      const req = http.request(`${server.url}/calibrate`, {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Marks': JSON.stringify(take.marks), 'Content-Length': String(body.length), Origin: server.url },
      }, (res) => {
        let rest = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          rest += chunk;
          for (let at = rest.indexOf('\n'); at >= 0; at = rest.indexOf('\n')) {
            const line = JSON.parse(rest.slice(0, at));
            rest = rest.slice(at + 1);
            lines.push(line);
            if (cancelAt?.(line)) req.destroy();
          }
        });
        res.on('error', () => {});
        res.on('close', () => resolve({ status: res.statusCode as number, lines, ms: Date.now() - t0, error: error || (res.statusCode === 200 ? '' : rest) }));
      });
      req.on('error', (err) => {
        error = String(err);
        if (!req.destroyed || !lines.length) resolve({ status: 0, lines, ms: Date.now() - t0, error });
      });
      req.end(body);
    });
    let slowest = 0;
    prober = setInterval(async () => {
      const t0 = Date.now();
      try {
        await (await fetch(`${server.url}/`)).text();
        slowest = Math.max(slowest, Date.now() - t0);
      } catch {
        slowest = Infinity;
      }
    }, 500);
    const warm = await analyse();
    await sleep(2000);
    const mem0 = await settledMemory(server.pid);
    const at = (stage: string, done: (line: any) => boolean) => (l: any) => l.type === 'progress' && l.stage === stage && done(l);
    const cancelPoints: [string, (l: any) => boolean][] = [
      ['at the start', (l) => l.type === 'start'],
      ['3 detector runs in', at('detect', (l) => l.done >= 3)],
      ['132 settings tried', at('replay', (l) => l.done >= 132)],
      ['all settings tried', at('replay', (l) => l.done === l.total)],
      ['the first sentence written out', at('transcribe', (l) => l.done >= 1)],
      ['half the sentences written out', at('transcribe', (l) => l.done >= l.total / 2)],
    ];
    const cancelled: { where: string; last: any; status: number }[] = [];
    for (const [where, point] of cancelPoints) {
      const a = await analyse(point);
      cancelled.push({ where, last: a.lines.at(-1), status: a.status });
      await sleep(100); // the next one as soon as a person could press Analyse again
    }
    // A meeting that starts while one runs (after the settings are tried): the analysis stops, the meeting comes first.
    let replayed: () => void = () => {};
    const tried = new Promise<void>((resolve) => (replayed = resolve));
    const stopped = analyse((l) => {
      if (l.type === 'progress' && l.stage === 'replay' && l.done === l.total) replayed();
      return false;
    });
    await Promise.race([tried, stopped]);
    const meetingAt = Date.now();
    const third = await play(server, meeting(v, { minutes: { R: 1 } }), { speed: 2, saveAudio: false });
    await close(third.ws);
    const byMeeting = await stopped;
    const whole: Analysis[] = [];
    for (let i = 0; i < (short ? 1 : 3); i++) whole.push(await analyse());
    clearInterval(prober);
    await sleep(3000);
    const mem1 = await settledMemory(server.pid);
    const cancels = (server.log().match(/Calibration analysis cancelled/g) ?? []).length;
    const summaryOf = (a: Analysis) => {
      const s = a.lines.at(-1)?.summary;
      if (!s) return 'none';
      const { at: _at, seconds: _seconds, ...rest } = s;
      return JSON.stringify(rest);
    };
    const same = whole.every((a) => summaryOf(a) === summaryOf(warm)) && summaryOf(warm) !== 'none';
    const sum = warm.lines.at(-1)?.summary;
    t.check('STRESS-CAL-02', 'the calibration\'s analysis on the room\'s local model, again and again: 6 cancelled at different steps, each next one (0.1 s later) accepted; one stopped by a meeting that starts while it runs (an error line, the meeting transcribed); then whole ones finding exactly what the first did; memory back, pages served throughout',
      warm.status === 200 && typeof sum?.wer.room === 'number' && sum.transcribed > 1 && cancelled.every((c) => c.status === 200 && c.last?.type !== 'result') && cancels >= 6
        && byMeeting.lines.at(-1)?.type === 'error' && byMeeting.lines.at(-1)?.code === 'busy' && third.finals.length > 0
        && whole.every((a) => a.status === 200 && a.lines.at(-1)?.type === 'result') && same && mem1 - mem0 <= 50 && slowest <= 1000,
      `the first ${warm.status} in ${(warm.ms / 1000).toFixed(0)} s: ${sum?.verdict}, WER ${JSON.stringify(sum?.wer)}, ${sum?.transcribed} settings written out; cancelled: ${cancelled.map((c) => `${c.where} (${c.status}, last ${c.last?.type === 'progress' ? `${c.last.stage} ${c.last.done}/${c.last.total}` : c.last?.type})`).join(', ')}; ${cancels} cancels logged; `
        + `a meeting ${((Date.now() - meetingAt) / 1000).toFixed(0)} s: the analysis ended with ${JSON.stringify(byMeeting.lines.at(-1))}, the meeting ${third.finals.length} lines; whole: ${whole.map((a) => `${a.status} ${(a.ms / 1000).toFixed(0)} s`).join(', ')}, ${same ? 'each as the first' : 'different from the first'}; memory ${mem0} → ${mem1} MB; slowest page request ${slowest} ms`);
  } finally {
    clearInterval(prober);
    keepLog(server, 'calibration-analysis');
    await server.stop();
  }
}

// ---------- run ----------

const GROUPS = {
  meet: () => longMeeting(2),
  mic3: () => (short ? t.skip('STRESS-MIC3-01', 'three mics for 2 hours', 'not in --short') : longMeeting(3)),
  mic4: () => longMeeting(4),
  load: async () => {
    await overload(MODEL, short ? 10 : 60, MODEL);
    if (!short && usable('canary-1b-v2')) await overload('canary-1b-v2', 20, 'canary-1b-v2');
  },
  cap: () => (short ? t.skip('STRESS-CAP-01', 'each model at 2× real time', 'not in --short') : capacity()),
  conn: async () => {
    await connections();
    await reconnects();
  },
  conc: concurrent,
  tune: tuning,
  disk,
  cal: async () => {
    await calibration();
    await calibrationAnalysis();
  },
  eng: () => (short ? t.skip('STRESS-ENG-01', 'the model process killed', 'not in --short') : engines()),
  permic: async () => {
    await perMicSettings();
    await twoModels();
    await micModelSwitches();
  },
};
for (const g of groups) {
  const t0 = Date.now();
  try {
    await GROUPS[g]();
  } catch (err: any) {
    t.check(`STRESS-${g.toUpperCase()}-RUN`, `the ${g} group ran to the end`, false, err.stack);
  }
  console.log(`(${g}: ${((Date.now() - t0) / 60000).toFixed(1)} min)\n`);
}
t.finish();
