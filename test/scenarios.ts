// Two-mic conversations streamed through a real server and model: each mic must get its own speaker's
// sentences, never the other's, and never the same sentence twice. Speakers are cut from the fixture; with
// --recordings two real recordings are used instead (they stay on this computer; never commit them).
// Then four people on four mics, the most the app takes (SCN-10, SCN-11; the fixture's voice, also with --recordings).
//
//   node test/scenarios.ts [--model canary-1b-v2] [--mic-model orukeet] [--speed 2] [--long] [--only SCN-02]
//   node test/scenarios.ts --recordings transcripts/a.wav,transcripts/b.wav
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { sharedWords, wordErrorRate } from '../lib/wer.ts';
import { config } from '../lib/config.ts';
import { MODELS, isAvailable, isInstalled } from '../lib/models.ts';
import { SR, startServer, streamWav, speakers, loadWav, saveWav, silence, concat, twoMics, scratch, suite } from './helpers.ts';
import { fourMicRoom, judge as judgeRoom, playMeeting, seats, truth } from './meeting.ts';
import type { StreamResult } from '../types/test.ts';

/** Who each mic must hear: a speaker, nobody (null), or either ('any'). */
type Expect = Record<string, 'A' | 'B' | null | 'any'>;
type JudgeOptions = { maxWer?: Record<string, number>, known?: boolean, compare?: boolean };

const args = process.argv.slice(2);
const option = <T>(name: string, fallback: T): string | T => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const model = option('--model', process.env.TEST_MODEL ?? 'parakeet-ro-110m');
const speed = option('--speed', model.startsWith('whisper') || model.startsWith('jackrabbit') ? '2' : '4');
const only = option('--only', null);
const recordings = option('--recordings', null);
const t = suite(`scenarios (${model}${recordings ? ', real recordings' : ''})`);
/**
 * A second model for a mic of its own (SCN-12): --mic-model, or a downloaded local model other than the room's, the
 * recommended ones first. Never the cloud model (TESTING.md §2 rule 9). Null when there is none.
 */
const micModel = option('--mic-model', process.env.TEST_MIC_MODEL ?? null) ?? MODELS
  .filter((m) => !m.cloud && m.id !== model && isInstalled(m) && isAvailable(m, { whisperBin: config.whisper.bin }))
  .sort((a, b) => Number(b.tier === 'recommended') - Number(a.tier === 'recommended'))[0]?.id ?? null;

let { A, B } = speakers();
if (recordings) [A, B] = recordings.split(',').map((f) => loadWav(f).subarray(0, 60 * SR));
const lead = (x: Float32Array) => concat(silence(1.5), x); // people start a moment after Start
const len = (x: Float32Array) => x.length / SR;
const dir = scratch('scenarios');
const server = await startServer({ model });
const pid = server.pid;
const memory = () => Math.round(Number(execSync(`ps -o rss= -p ${pid}`).toString()) / 1024);

const modelMs: number[] = []; // model time per sentence, for the performance line at the end (TESTING.md PERF-01)

/** Stream two mic signals; returns sentences with mic numbers 1/2. */
async function two(name: string, m1: Float32Array, m2: Float32Array) {
  const f1 = path.join(dir, `${name}-mic1.wav`);
  const f2 = path.join(dir, `${name}-mic2.wav`);
  saveWav(f1, m1);
  saveWav(f2, m2);
  const r = await streamWav(server.port, [f1, '--mic2', f2, '--model', model, '--speed', speed]);
  if (r.timedOut || r.code !== 0) console.log(r.out.split('\n').slice(-12).join('\n'));
  modelMs.push(...r.finals.map((f) => f.ms));
  return r;
}

/**
 * Per-mic profiles (each mic its own), set as the page would, on a connection of their own: `profile` (a name, its
 * settings, and on a later step its model) on mic slot `mic`, the rest on the room's. Returns a function that puts
 * the room's settings back on every mic and deletes the profile. Settings are the server's, for every connection.
 */
async function ownSettings(mic: number, profile: Record<string, unknown>) {
  const ws = new WebSocket(server.ws(''));
  const msgs: any[] = [];
  ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
  await new Promise((resolve, reject) => (ws.once('open', resolve), ws.once('error', reject)));
  const answer = async (pick: (m: any) => boolean, ms = 10000) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise((r) => setTimeout(r, 50))) {
      const m = msgs.find(pick);
      if (m) return m;
    }
    throw new Error(`no answer from the server to the per-mic settings (${JSON.stringify(profile)})`);
  };
  ws.send(JSON.stringify({ type: 'createProfile', ...profile, ref: 'scn' }));
  const done = await answer((m) => (m.type === 'profileDone' || m.type === 'profileRefused') && m.ref === 'scn');
  if (done.type === 'profileRefused') throw new Error(`profile refused: ${done.message}`);
  ws.send(JSON.stringify({ type: 'micMode', mode: 'perMic' }));
  ws.send(JSON.stringify({ type: 'assign', mic, profile: done.id }));
  await answer((m) => m.type === 'micSettings' && m.mode === 'perMic' && m.assign[mic] === done.id);
  // A model of its own loads first (up to 10 minutes: a first load converts or compiles), as a person would wait for it.
  if (profile.model) await answer((m) => m.type === 'micModels' && m.mics[mic].model === profile.model && m.mics[mic].state !== 'loading', 600000);
  const state = msgs.filter((m) => m.type === 'micModels').at(-1);
  if (profile.model && state?.mics[mic].state !== 'ready') throw new Error(`Mic ${mic + 1}'s model did not load: ${state?.mics[mic].message}`);
  return async () => {
    ws.send(JSON.stringify({ type: 'micMode', mode: 'shared' }));
    ws.send(JSON.stringify({ type: 'deleteProfile', id: done.id }));
    await answer((m) => m.type === 'micSettings' && m.mode === 'shared' && !m.profiles.length);
    ws.close();
  };
}

// One-mic references: what the model writes for each speaker alone.
const refs: Record<string, string> = {};
for (const [name, x] of Object.entries({ A, B })) {
  const f = path.join(dir, `ref-${name}.wav`);
  saveWav(f, lead(x));
  refs[name] = (await streamWav(server.port, [f, '--model', model, '--speed', speed])).finals.map((s) => s.text).join(' ');
}
console.log(`references: A ${refs.A.split(' ').length} words, B ${refs.B.split(' ').length} words\n`);

/** Whose words a sentence is; '?' when too short to tell (under three content words in common). */
function owner(text: string) {
  const a = sharedWords(text, refs.A).count;
  const b = sharedWords(text, refs.B).count;
  return Math.max(a, b) < 3 || a === b ? '?' : a > b ? 'A' : 'B';
}

/**
 * expect: { 1: 'A' | 'B' | null | 'any', 2: ... } — null: that mic must stay silent; 'any': either speaker.
 * maxWer: { 1: 0.25 } — the mic's text may differ from its speaker's one-mic reference at most this much.
 */
function judge(id: string, title: string, { finals, timedOut, seconds }: StreamResult, expect: Expect, { maxWer = {}, known = false, compare = true }: JudgeOptions = {}) {
  if (timedOut) return t.check(id, title, false, `timed out after ${seconds.toFixed(0)} s`, { known });
  const byMic = [1, 2].map((m) => finals.filter((f) => f.mic === m));
  const wrong = finals.filter((f) => expect[f.mic] !== 'any' && (expect[f.mic] === null || (owner(f.text) !== '?' && owner(f.text) !== expect[f.mic])));
  const both = byMic[0].filter((f) => byMic[1].some((g) => Math.min(f.end, g.end) - Math.max(f.start, g.start) > 0.5
    && sharedWords(f.text, g.text).count >= 2 && sharedWords(f.text, g.text).ratio > 0.5));
  const wer: Record<string, number> = {};
  for (const m of [1, 2]) {
    const who = expect[m]; // null or 'any' name no reference
    if (compare && who && refs[who]) wer[m] = wordErrorRate(refs[who], byMic[m - 1].map((f) => f.text).join(' '));
  }
  const tooDifferent = Object.entries(maxWer).filter(([m, max]) => wer[m] > max);
  const ok = !wrong.length && !both.length && !tooDifferent.length;
  const detail = `mic1 ${byMic[0].length}, mic2 ${byMic[1].length} sentences; wrong mic ${wrong.length}; on both ${both.length}`
    + `; vs reference ${Object.entries(wer).map(([m, w]) => `mic${m} ${(w * 100).toFixed(0)}%`).join(', ') || '—'}`;
  t.check(id, title, ok, detail, { known });
  if (!ok) {
    for (const f of wrong) console.log(`     wrong mic${f.mic} #${f.id} [${f.start}–${f.end}] ${f.text.slice(0, 80)}`);
    for (const f of both) console.log(`     on both mics [${f.start}–${f.end}] ${f.text.slice(0, 80)}`);
  }
  if (known && ok) console.log(`     ↑ a known limit now passes: move ${id} to the regular cases in TESTING.md`);
  return ok;
}

const scenarios: [id: string, title: string, run: () => Promise<StreamResult>, expect: Expect, opts?: JudgeOptions][] = [
  ['SCN-01', 'turn-taking: A talks, then B answers (B on Bluetooth: 150 ms late, 6 dB louder)', () =>
    two('s1', ...twoMics(lead(concat(A, silence(1), silence(len(B)))), lead(concat(silence(len(A) + 1), B)), { bleedDb: 12, lagMs: 150, gain2Db: 6 })),
  { 1: 'A', 2: 'B' }, { maxWer: { 1: 0.25, 2: 0.25 } }],
  ['SCN-02', 'both talk at once (lapel mics: the other person 12 dB quieter; B on Bluetooth)', () =>
    two('s2', ...twoMics(lead(A), lead(B), { bleedDb: 12, lagMs: 150 })), { 1: 'A', 2: 'B' }],
  ['SCN-03', 'both talk at once, table mics (the other person only 6 dB quieter)', () =>
    two('s3', ...twoMics(lead(A), lead(B), { bleedDb: 6 })), { 1: 'A', 2: 'B' }],
  ['SCN-04', 'only A talks; mic 2 is a louder, noisier Bluetooth mic', () =>
    two('s4', ...twoMics(lead(A), silence(1.5 + len(A)), { bleedDb: 6, lagMs: 150, gain2Db: 12, noise2: -50 })), { 1: 'A', 2: null }, { maxWer: { 1: 0.25 } }],
  ['SCN-05', 'the same audio on both mics (the same mic picked twice): every sentence once', async () => {
    const [m] = twoMics(lead(A), silence(1.5 + len(A)), { bleedDb: 60 });
    return two('s5', m, m);
  }, { 1: 'any', 2: 'any' }],
  ['SCN-06', 'mic 2 is not connected (sends silence) while A talks', async () => {
    const [m] = twoMics(lead(A), silence(1.5 + len(A)), { bleedDb: 60 });
    return two('s6', m, new Float32Array(m.length));
  }, { 1: 'A', 2: null }, { maxWer: { 1: 0.25 } }],
  // Each mic its own settings (per-mic profiles): the copy check across mics that cut sentences in different places.
  ['SCN-09', 'both talk at once, table mics (6 dB), Mic 1 on a profile that waits 3 s before a sentence ends, Mic 2 on the room\'s settings', async () => {
    const restore = await ownSettings(0, { name: 'SCN-09 Mic 1', tuning: { silenceMs: 3000 } });
    try {
      return await two('s9', ...twoMics(lead(A), lead(B), { bleedDb: 6 }));
    } finally {
      await restore();
    }
  }, { 1: 'A', 2: 'B' }],
  // Each mic its own model: Mic 2 on a second downloaded model, next to the room's on Mic 1.
  ['SCN-12', `turn-taking (as SCN-01), Mic 2 on a model of its own (${micModel ?? 'none downloaded'}): each mic's lines from its own model`, async () => {
    const restore = await ownSettings(1, { name: 'SCN-12 Mic 2', model: micModel });
    try {
      const r = await two('s10', ...twoMics(lead(concat(A, silence(1), silence(len(B)))), lead(concat(silence(len(A) + 1), B)), { bleedDb: 12, lagMs: 150, gain2Db: 6 }));
      const models = [1, 2].map((mic) => [...new Set(r.finals.filter((f) => f.mic === mic).map((f) => f.model))].join('+') || '—');
      t.check('SCN-12', `Mic 1's lines from the room's model (${model}), Mic 2's from its own (${micModel})`, models[0] === model && models[1] === micModel, `models: mic1 ${models[0]}, mic2 ${models[1]}`);
      return r;
    } finally {
      await restore();
    }
  }, { 1: 'A', 2: 'B' }, { compare: false }],
  ['KNOWN-01', 'turn-taking where the close mic is much noisier than the other (-50 vs -70 dBFS)', () =>
    two('k1', ...twoMics(lead(concat(A, silence(1), silence(len(B)))), lead(concat(silence(len(A) + 1), B)), { bleedDb: 12, noise1: -50, noise2: -70 })),
  { 1: 'A', 2: 'B' }, { known: true }],
];

for (const [id, title, run, expect, opts = {}] of scenarios) {
  if (only && id !== only) continue;
  if (id === 'SCN-12' && !micModel) {
    t.skip(id, title, `no second local model is downloaded (the room's is ${model})`);
    continue;
  }
  const r = await run();
  // The "same audio" case can't be told apart by speaker: check only that nothing appears twice.
  judge(id, title, r, expect, opts);
}

// ---------- four mics, the most the app takes (meeting.ts: fourMicRoom) ----------
// Four people, each on a mic of their own with its own lag, gain and noise: in turn on mics 1, 2, 3 and 4, then the
// people on mics 3 and 4 at once, then mic 1 again. Judged as the stress tier judges a meeting (seats(), judge()): every
// line in the time and with the words of its own mic's person, no sentence on two mics, every sentence heard on its
// speaker's mic, and the five said alone written with at least half of their words.
const rooms: [id: string, title: string, bleedDb: number | null][] = [
  ['SCN-10', 'four people on four mics, each hearing the other three 12 dB quieter: in turn, then mics 3 and 4 at once, then mic 1', null],
  ['SCN-11', 'the same four people on table mics (the other three only 6 dB quieter)', 6],
];
for (const [id, title, bleedDb] of rooms) {
  if (only && id !== only) continue;
  const m = fourMicRoom({ bleedDb });
  const r = await playMeeting(server.ws('?mics'), m, { speed: Number(speed) });
  modelMs.push(...r.finals.map((f) => f.ms));
  const lines = r.finals.map((f) => ({ mic: f.mic, start: f.start, end: f.end, text: f.text }));
  const placed = seats(m, lines);
  const words = judgeRoom(truth(m), lines).all;
  const ok = !r.timedOut && placed.ok && words.solo.caught === words.solo.n;
  t.check(id, title, ok, `${r.timedOut ? 'a sentence never came back; ' : ''}${placed.detail}; lines per mic ${placed.perMic.join(', ')}; `
    + `said alone: ${words.solo.caught} of ${words.solo.n} written, at once: ${words.overlapped.caught} of ${words.overlapped.n}`);
  if (!ok) for (const f of r.finals) console.log(`     mic${f.mic + 1} #${f.id} [${f.start}–${f.end}] ${f.text.slice(0, 80)}`);
}

if (args.includes('--long') && (!only || only === 'SCN-07')) {
  // ~10 minutes: X (mic 1) and Y (mic 2, Bluetooth) take turns of 6-9 s, a quarter of them overlapping by 2 s.
  const turns: number[] = [];
  let x: [number, Float32Array][] = [];
  let y: [number, Float32Array][] = [];
  let tx = 0;
  for (let i = 0, at = 1.5; at < 600; i++) {
    const who = i % 2;
    const clip = who ? B : A;
    const start = Math.max(0, at - (i && i % 4 === 0 ? 2 : 0));
    (who ? y : x).push([start, clip]);
    turns.push(start);
    at = start + len(clip) + 1;
    tx = Math.max(tx, at);
  }
  const build = (parts: [number, Float32Array][]) => {
    const out = new Float32Array(Math.round(tx * SR));
    for (const [start, clip] of parts) out.set(clip.subarray(0, out.length - Math.round(start * SR)), Math.round(start * SR));
    return out;
  };
  const before = memory();
  const r = await two('long', ...twoMics(build(x), build(y), { bleedDb: 12, lagMs: 150, gain2Db: 4 }));
  const after = memory();
  // The speakers repeat, so there is no one-mic reference to compare the whole text with.
  judge('SCN-07', `a ${Math.round(tx / 60)}-minute conversation, ${turns.length} turns (some overlapping)`, r, { 1: 'A', 2: 'B' }, { compare: false });
  t.check('SCN-08', 'server memory stays flat over the long conversation', after - before < 60, `${before} → ${after} MB`);
}

if (modelMs.length) {
  const ms = modelMs.sort((a, b) => a - b);
  const at = (p: number) => ms[Math.floor(p * (ms.length - 1))];
  console.log(`\nmodel time per sentence (${model}): median ${at(0.5)} ms, p90 ${at(0.9)} ms, max ${ms.at(-1)} ms over ${ms.length} sentences`);
}
await server.stop();
fs.rmSync(dir, { recursive: true, force: true });
t.finish();
