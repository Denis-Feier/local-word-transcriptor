// The synthetic meeting for the stress tier (TESTING.md §14.2): a script of blocks (who talks, the room, events),
// voiced from the sentence bank, played 100 ms at a time the way the page sends it, with the ground truth of who
// said what and when, and the judge that compares a server's lines with that truth (§14.3).
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { decodeWav } from '../lib/wav.ts';
import { sharedWords, wordErrorRate, words } from '../lib/wer.ts';
import { HEAVY, ROOT, SR, FIXTURE, THERMAL_LEVELS, loadWav, room } from './helpers.ts';

export const CHUNK = 1600; // 100 ms, as the page sends it
const STEP = CHUNK / SR;
const BANK = path.join(ROOT, 'test', 'fixtures', 'meeting-ro.txt');
const CACHE = path.join(os.tmpdir(), 'transcriber-meeting-voices');
const RATES = [180, 205, 160, 192]; // words per minute: each person speaks at their own pace
const FIXTURE_SENTENCES: [start: number, end: number, text: string][] = [
  [0, 6.8, 'Bună ziua, mă numesc Ioana și astăzi vreau să vă povestesc despre o călătorie în munții Carpați.'],
  [7.3, 13.0, 'A fost o experiență frumoasă, deși ploaia ne-a ținut în cabană două zile.'],
  [13.4, 15.9, 'Ce părere aveți, mergem și la anul?'],
];

/**
 * The mics, as many as the app takes (MAX_MICS, four): a wired one, a Bluetooth one (late, louder), a USB one and a
 * second wireless one (a little late, a little louder). A mic's noise has its own seed (Room), and no lag here is
 * above mic 2's, so a meeting on fewer mics sounds the same whatever comes after them in this list.
 */
export const MICS = [
  { lag: 0, gainDb: 0, noiseDb: -58 },
  { lag: 0.15, gainDb: 4, noiseDb: -58 },
  { lag: 0.02, gainDb: -3, noiseDb: -55 },
  { lag: 0.08, gainDb: 2, noiseDb: -56 },
];
// How loud each person is on each mic (dB). With two mics, the third person shares mic 1, farther than its owner.
const PLACES = {
  1: [[0], [0], [0]],
  2: [[0, -12], [-12, 0], [-6, -16]],
  3: [[0, -12, -12], [-12, 0, -12], [-12, -12, 0]],
  4: [[0, -12, -12, -12], [-12, 0, -12, -12], [-12, -12, 0, -12], [-12, -12, -12, 0]],
};
const SPEAKER_DB = -18; // the speaker in the room, as each mic hears it
const SPEAKER_LAG = 0.02;
const GAP = 0.3; // the page reopens its capture when the mics change: no audio for this long

/** Blocks and their minutes. A block left out (or 0) is skipped; R2 repeats R exactly. */
export const SCRIPTS: Record<string, Record<string, number>> = {
  full: { R: 15, shared: 60, presentation: 20, debate: 20, break: 15, hvac: 40, flaky: 30, changes: 20, R2: 15 },
  short: { R: 4, shared: 5, presentation: 3, debate: 3, break: 2, hvac: 4, flaky: 4, changes: 5, R2: 4 },
  mic3: { R: 20, debate: 20, hvac: 40, flaky: 25, R2: 15 },
  // Four mics, the most the app takes: an hour, with mics leaving and joining (changes); in --short, 20 minutes.
  mic4: { R: 10, debate: 12, hvac: 10, flaky: 10, changes: 8, R2: 10 },
  mic4short: { R: 4, debate: 4, flaky: 3, changes: 5, R2: 4 },
  soak: { R: 8, debate: 8, break: 4 },
};
const ORDER = ['R', 'shared', 'presentation', 'debate', 'break', 'hvac', 'flaky', 'changes', 'R2'];

/** The full script stretched to `hours`: blocks shared, hvac and flaky take the difference. */
export function hoursScript(hours) {
  const script = { ...SCRIPTS.full };
  const k = (hours * 60 - 105) / 130;
  for (const b of ['shared', 'hvac', 'flaky']) script[b] = Math.max(1, Math.round(script[b] * k));
  return script;
}

/** Words the judge counts (three letters or more, as sharedWords does). */
export const contentWords = (text) => (text ? words(text, { diacritics: false }).filter((w) => w.length > 2).length : 0);

export function random(seed) {
  let s = (Math.abs(seed) % 2147483646) + 1;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}
const hash = (text) => [...text].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 2147483647, 7);

/** Cut the silence `say` leaves around a sentence (keep 30 ms). */
function trim(x) {
  const loud = (i) => Math.abs(x[i]) > 0.003;
  let a = 0;
  while (a < x.length && !loud(a)) a++;
  let b = x.length - 1;
  while (b > a && !loud(b)) b--;
  const pad = Math.round(0.03 * SR);
  return x.slice(Math.max(0, a - pad), Math.min(x.length, b + pad));
}

const clip = (text, samples) => ({ text, samples, roomed: room(samples), short: text !== null && contentWords(text) < 3 });

/** The fixture's three sentences as clips: the same voice on every computer (voices() speaks with what it has). */
export function fixtureClips() {
  const all = loadWav(FIXTURE);
  return FIXTURE_SENTENCES.map(([a, b, text]) => clip(text, all.slice(Math.round(a * SR), Math.round(b * SR))));
}

function hasIoana() {
  try {
    return process.platform === 'darwin' && /^Ioana\s/m.test(execFileSync('say', ['-v', '?']).toString());
  } catch {
    return false;
  }
}

async function say(text, rate) {
  const file = path.join(CACHE, `${createHash('sha1').update(`${rate}|${text}`).digest('hex').slice(0, 16)}.wav`);
  if (!fs.existsSync(file)) {
    const tmp = `${file}.${process.pid}.tmp`; // parallel lanes share the cache: write, then rename
    await promisify(execFile)('say', ['-v', 'Ioana', '-r', String(rate), '-o', tmp, '--file-format=WAVE', '--data-format=LEI16@16000', text]);
    fs.renameSync(tmp, file);
  }
  return trim(decodeWav(fs.readFileSync(file)).samples);
}

/** Pieces of 6–12 s of a real recording, cut at its quietest moment; their text comes from the model later. */
function pieces(file) {
  const x = loadWav(file).subarray(0, 10 * 60 * SR);
  const level = (at) => {
    let sum = 0;
    for (let i = at; i < at + 512 && i < x.length; i++) sum += x[i] * x[i];
    return sum;
  };
  const out: ReturnType<typeof clip>[] = [];
  for (let start = 0; start + 6 * SR < x.length;) {
    let cut = Math.min(x.length, start + 12 * SR);
    for (let at = start + 6 * SR; at < Math.min(x.length - 512, start + 12 * SR); at += 512) if (level(at) < level(cut)) cut = at;
    const piece = x.slice(start, cut);
    if (Math.sqrt(piece.reduce((s, v) => s + v * v, 0) / piece.length) > 0.005) out.push(clip(null, piece));
    start = cut;
  }
  return out;
}

// ---------- FLEURS voices: a computer without the Ioana voice (Windows, Linux) ----------

const FLEURS = path.join(ROOT, 'benchmarks', 'data', 'fleurs-ro'); // lib/benchmark/dataset.ts; npm run setup:tests downloads it
const fleursReady = () => fs.existsSync(path.join(FLEURS, 'test.tsv')) && fs.existsSync(path.join(FLEURS, 'test'));
const db = (x: number) => 20 * Math.log10(Math.max(x, 1e-9));
const FRAME = 512;
const frameLevels = (x: Float32Array) => {
  const out: number[] = [];
  for (let i = 0; i + FRAME <= x.length; i += FRAME) {
    let sum = 0;
    for (let k = 0; k < FRAME; k++) sum += x[i + k] * x[i + k];
    out.push(db(Math.sqrt(sum / FRAME)));
  }
  return out;
};
const percentile = (xs: number[], q: number) => [...xs].sort((a, b) => a - b)[Math.floor(q * (xs.length - 1))];

/**
 * A FLEURS clip as a voice of the meeting (issue #3's harness): its own room noise gated away (it would come and go
 * with the voice: the meeting adds the room itself), cut to its speech (60 ms kept) and its loud part (p90) at -14 dBFS.
 */
function fleursClip(c: { file: string, text: string, p05: number, p90: number }) {
  const x = loadWav(path.join(FLEURS, 'test', c.file));
  const lv = frameLevels(x);
  const target = lv.map((v) => (v >= c.p05 + 12 ? 1 : v <= c.p05 + 4 ? 0.02 : 0.02 + (0.98 * (v - c.p05 - 4)) / 8));
  const g = target.map((v, i) => Math.max(v, target[i + 1] ?? 0, 0.6 * (target[i - 1] ?? 0), 0.3 * (target[i - 2] ?? 0))); // open early, close slowly
  const gated = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) {
    const f = i / FRAME - 0.5;
    const a = Math.max(0, Math.min(g.length - 1, Math.floor(f)));
    const b = Math.min(g.length - 1, a + 1);
    const w = Math.min(1, Math.max(0, f - a));
    gated[i] = x[i] * ((g[a] ?? 0.02) * (1 - w) + (g[b] ?? 0.02) * w);
  }
  const loud = c.p05 + 12;
  const first = Math.max(0, lv.findIndex((v) => v > loud) * FRAME - 960);
  const last = Math.min(x.length, (lv.length - [...lv].reverse().findIndex((v) => v > loud)) * FRAME + 960);
  const gain = 10 ** ((-14 - c.p90) / 20);
  return clip(c.text, Float32Array.from(gated.subarray(first, last), (v) => v * gain));
}

/**
 * Each person's voice from FLEURS Romanian: the clean readings (noise under -50 dB, 22 dB of speech above it, under
 * 14 s), one per sentence so nobody repeats anyone, dealt in turn to the people. Their levels are measured once and
 * kept in the temp folder.
 */
function fleursVoices(people: number, keep: (i: number) => boolean) {
  const statsFile = path.join(CACHE, `fleurs-${fs.statSync(path.join(FLEURS, 'test.tsv')).mtimeMs}.json`);
  let stats: { id: string, file: string, text: string, p05: number, p90: number, sec: number }[];
  if (fs.existsSync(statsFile)) stats = JSON.parse(fs.readFileSync(statsFile, 'utf8'));
  else {
    stats = fs.readFileSync(path.join(FLEURS, 'test.tsv'), 'utf8').trim().split('\n').map((l) => l.split('\t'))
      .filter(([, file]) => file && fs.existsSync(path.join(FLEURS, 'test', file)))
      .sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
      .map(([id, file, text]) => {
        const x = loadWav(path.join(FLEURS, 'test', file));
        const lv = frameLevels(x);
        return { id, file, text: text.replace(/[„”«»"]/g, '').trim(), p05: percentile(lv, 0.05), p90: percentile(lv, 0.9), sec: x.length / SR };
      });
    fs.mkdirSync(CACHE, { recursive: true });
    fs.writeFileSync(`${statsFile}.${process.pid}.tmp`, JSON.stringify(stats));
    fs.renameSync(`${statsFile}.${process.pid}.tmp`, statsFile); // parallel lanes share the cache
  }
  const once = new Map<string, (typeof stats)[number]>();
  for (const c of stats) if (c.p05 < -50 && c.p90 - c.p05 > 22 && c.sec < 14 && !once.has(c.id)) once.set(c.id, c);
  const list = [...once.values()].filter((_, i) => keep(i));
  const out: ReturnType<typeof clip>[][] = Array.from({ length: people }, () => []);
  list.forEach((c, i) => out[i % people].push(fleursClip(c)));
  return { source: `FLEURS Romanian (${list.length} sentences, real voices; no Ioana voice here)`, people: out };
}

/**
 * Each person's voice: a list of clips { text, samples, roomed, short }. The sentence bank spoken by macOS
 * `say -v Ioana` at the person's pace (cached in the temp folder); without that voice (Windows, Linux), real people
 * reading FLEURS sentences, once the benchmark's set is downloaded (npm run setup:tests), else the fixture's three
 * sentences; with recordings, pieces of those (text null until the caller fills it in). keep(i) picks sentences.
 */
export async function voices({ people = 3, recordings = null, keep = () => true }: { people?: number, recordings?: string | null, keep?: (i: number) => boolean } = {}) {
  if (recordings) {
    const files = recordings.split(',');
    return { source: 'recordings', people: Array.from({ length: people }, (_, p) => pieces(files[p % files.length])) };
  }
  if (!hasIoana() && fleursReady()) return fleursVoices(people, keep);
  if (!hasIoana()) {
    const clips = fixtureClips();
    return { source: 'fixture (no Ioana voice)', people: Array.from({ length: people }, () => clips) };
  }
  fs.mkdirSync(CACHE, { recursive: true });
  const texts = fs.readFileSync(BANK, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).filter((_, i) => keep(i));
  const out: ReturnType<typeof clip>[][] = [];
  for (let p = 0; p < people; p++) {
    const clips: ReturnType<typeof clip>[] = [];
    for (let i = 0; i < texts.length; i += 8) {
      const batch = texts.slice(i, i + 8);
      const audio = await Promise.all(batch.map((text) => say(text, RATES[p % RATES.length])));
      batch.forEach((text, j) => clips.push(clip(text, audio[j])));
    }
    out.push(clips);
  }
  return { source: `sentence bank (${texts.length} sentences, say -v Ioana)`, people: out };
}

// ---------- the script ----------

/** A short sound every mic hears: a door, a chair, typing. */
function transient(rng, kind) {
  const n = Math.round({ door: 0.25, chair: 0.5, keys: 3 }[kind] * SR);
  const x = new Float32Array(n);
  let y = 0;
  if (kind === 'keys') {
    for (let at = 0; at < n - 80; at += Math.round((0.1 + rng() * 0.1) * SR)) for (let i = 0; i < 64; i++) x[at + i] = (rng() * 2 - 1) * 0.05;
    return x;
  }
  for (let i = 0; i < n; i++) {
    const env = kind === 'door' ? 0.25 * Math.exp(-i / (0.04 * SR)) : 0.03 * Math.sin((Math.PI * i) / n);
    x[i] = y = y + (kind === 'door' ? 0.5 : 0.1) * ((rng() * 2 - 1) * env - y);
  }
  return x;
}

/**
 * The meeting for `voice` (from voices()): blocks of minutes in a fixed order (SCRIPTS), on 2 to 4 mics, a person
 * at each (voice.people must hold as many; on two mics a third person shares mic 1).
 * Times are meeting seconds. Returns the utterances (ground truth), events, blocks and what the room does when.
 */
export function meeting(voice: Awaited<ReturnType<typeof voices>>, { minutes = SCRIPTS.full, mics = 2, seed = 1 }: { minutes?: Record<string, number>, mics?: number, seed?: number } = {}) {
  const homeOf = (p) => (mics === 2 && p === 2 ? 0 : p);
  const utterances: any[] = []; // { person, home, start, end, text, clip, block, kind, first }, then finishMeeting() adds orphan and solo
  const events: any[] = []; // { t, type: 'layout' | 'tuning' | 'clear', ... }
  const dropouts: { mic: number; start: number; end: number }[] = []; // digital silence
  const transients: { start: number; samples: Float32Array; gains: number[]; kind: string }[] = [];
  const ramps: { start: number; end: number }[] = []; // the air conditioning (noise +12 dB)
  const speaker: { start: number; end: number }[] = []; // the speaker in the room plays the voices
  const blocks: { name: string; start: number; end: number }[] = [];
  const pick = (rng, list, avoid) => {
    const ok = list.filter((c) => !avoid.has(c.text));
    return ok[Math.floor(rng() * ok.length)] ?? list[0];
  };
  const longOf = (p) => voice.people[p].filter((c) => !c.short);
  const shortOf = (p) => voice.people[p].filter((c) => c.short);
  const speak = (p, c, start, block, kind, first) => {
    const u = { person: p, home: homeOf(p), start, end: start + c.samples.length / SR, text: c.text, clip: c, block, kind, first };
    utterances.push(u);
    return u;
  };
  // Said by anyone in the last minute (or still being said): people rarely repeat each other word for word.
  const busy = (t) => new Set(utterances.filter((u) => u.end > t - 60).map((u) => u.text));

  /** People taking turns: 1–4 sentences each, a share of the turns starting before the previous one ends. */
  const discussion = (rng, block, at, len, who, { overlap = 0.25, most = 3.5, replies = 0 } = {}) => {
    let prev: { person: number, start: number, end: number } | null = null;
    for (;;) {
      const others = who.filter((p) => p !== prev?.person);
      const person = others[Math.floor(rng() * others.length)];
      const start = prev && rng() < overlap
        ? prev.end - Math.max(0.3, Math.min(0.5 + rng() * most, prev.end - prev.start - 0.5))
        : (prev?.end ?? at) + 0.5 + rng() * 1.5;
      const n = 1 + Math.floor(rng() ** 1.6 * 4);
      if (start + 8 > at + len) break;
      let t = start;
      let last: ReturnType<typeof speak> | null = null;
      for (let i = 0; i < n && t + 6 < at + len; i++) {
        last = speak(person, pick(rng, longOf(person), busy(t)), t, block, 'turn', i === 0);
        t = last.end + 0.25 + rng() * 0.2; // shorter than the pause that ends a sentence
      }
      if (!last) break;
      if (replies && rng() < replies && last.end - start > 3) {
        const listener = who.filter((p) => p !== person)[0];
        const c = shortOf(listener);
        if (c.length) speak(listener, c[Math.floor(rng() * c.length)], start + (last.end - start) / 2, block, 'reply', true);
      }
      prev = { person, start, end: last.end };
    }
  };

  let t = 1.5; // people start a moment after Start, when the gate learns each mic's noise
  for (const name of ORDER) {
    const len = (minutes[name] ?? 0) * 60;
    if (!len) continue;
    const rng = random(hash(name === 'R2' ? 'R' : name) + seed);
    const at = t;
    const two = [0, 1];
    const all = mics >= 3 ? Array.from({ length: mics }, (_, p) => p) : two;
    if (name === 'R' || name === 'R2' || name === 'hvac' || name === 'flaky' || name === 'changes') discussion(rng, name, at, len, all);
    if (name === 'shared') discussion(rng, name, at, len, [0, 1, 2]);
    if (name === 'debate') discussion(rng, name, at, len, all, { overlap: 0.5, most: 3.5, replies: 0.4 });
    if (name === 'presentation') {
      const questions = [0.25, 0.5, 0.75].map((f) => at + f * len);
      let first = true;
      for (let s = at; s + 15 < at + len;) {
        if (questions.length && s >= questions[0]) {
          questions.shift();
          const q = speak(1, pick(rng, longOf(1), busy(s)), s + 1, name, 'question', true);
          s = q.end + 1;
          first = true;
          continue;
        }
        const u = speak(0, pick(rng, longOf(0), busy(s)), s, name, 'talk', first);
        first = false;
        s = u.end + 0.2 + rng() * 0.3;
      }
    }
    if (name === 'break') {
      for (let s = at + 10 + rng() * 20; s + 5 < at + len; s += 15 + rng() * 25) {
        const kind = ['door', 'chair', 'keys'][Math.floor(rng() * 3)];
        transients.push({ start: s, samples: transient(rng, kind), gains: Array.from({ length: mics }, () => 10 ** (-(rng() * 8) / 20)), kind });
      }
    }
    if (name === 'hvac') ramps.push({ start: at + 0.1 * len, end: at + 0.85 * len });
    if (name === 'flaky') {
      const scale = Math.min(1, len / 1800);
      [5, 20, 90, 10, 45, 30].forEach((d, i) => {
        const dur = Math.max(3, d * scale);
        const mid = at + ((i + 0.5) / 6) * len;
        dropouts.push({ mic: 1, start: mid - dur / 2, end: mid + dur / 2 });
      });
    }
    if (name === 'changes') {
      const ev = (f, e) => events.push({ t: Math.round((at + f * len) / STEP) * STEP, ...e });
      ev(0.1, { type: 'layout', count: mics - 1 });
      ev(0.2, { type: 'layout', count: mics });
      ev(0.3, { type: 'tuning', values: { silenceMs: 1000 } });
      ev(0.35, { type: 'tuning', values: { vadThreshold: 0.35, crosstalkDb: 12 } });
      ev(0.4, { type: 'tuning', reset: true });
      ev(0.55, { type: 'clear' });
      ev(0.65, { type: 'layout', count: mics - 1 });
      ev(0.75, { type: 'layout', count: mics });
      speaker.push({ start: at + 0.45 * len, end: at + 0.95 * len });
    }
    blocks.push({ name, start: at, end: at + len });
    t = at + len;
  }
  utterances.sort((a, b) => a.start - b.start);
  events.sort((a, b) => a.t - b.t);
  return finishMeeting({ mics, length: t + 2, utterances, events, dropouts, transients, ramps, speaker, blocks, voice: voice.source });
}

/**
 * A meeting from given utterances ({ person, start, clip }): for short checks that need exact control. events: the
 * mics that leave and come back ({ t, type: 'layout', count }), as meeting()'s changes block has them.
 */
export function meetingFrom(utterances: any[], { mics = 2, length, events = [], bleedDb = null }: { mics?: number, length?: number, events?: any[], bleedDb?: number | null } = {}) {
  const list = utterances.map((u) => ({ home: mics === 2 && u.person === 2 ? 0 : u.person, end: u.start + u.clip.samples.length / SR, text: u.clip.text, block: 'R', kind: 'turn', first: true, ...u }));
  const end = Math.max(...list.map((u) => u.end));
  // bleedDb: how much quieter every mic hears the people who are not its own (PLACES: 12 dB), a person at each mic.
  const places = bleedDb === null ? undefined : Array.from({ length: mics }, (_, person) => Array.from({ length: mics }, (_, mic) => (mic === person ? 0 : -bleedDb)));
  return finishMeeting({ mics, length: length ?? end + 2, utterances: list, events: [...events].sort((a, b) => a.t - b.t), dropouts: [], transients: [], ramps: [], speaker: [], blocks: [{ name: 'R', start: 0, end: end + 2 }], voice: 'given', places });
}

/**
 * Four people at a table, each with a mic of their own (four: the most the app takes), saying the fixture's three
 * sentences: one after the other on mics 1, 2, 3 and 4, then the people on mics 3 and 4 at the same time, then the
 * person on mic 1 again. 7 utterances in 41 s; every mic hears the other three people 12 dB down, through the room.
 * fourthAway: the fourth mic is taken out in the page after the first turn and chosen again just before its person's
 * first word (FOUR_MIC_ROOM.away), so the page sends three mics meanwhile and reopens its capture twice.
 */
export function fourMicRoom({ fourthAway = false, bleedDb = null }: { fourthAway?: boolean, bleedDb?: number | null } = {}) {
  const [s1, s2, s3] = fixtureClips();
  const said: [person: number, start: number, clip: ReturnType<typeof clip>][] = [
    [0, 1.5, s1], [1, 9.5, s2], [2, 16.5, s3], [3, 20, s1], [2, 28, s2], [3, 28.6, s1], [0, 36.5, s3],
  ];
  const at = (t: number) => Math.round(t / STEP) * STEP;
  const events = fourthAway ? [{ t: at(FOUR_MIC_ROOM.away[0]), type: 'layout', count: 3 }, { t: at(FOUR_MIC_ROOM.away[1]), type: 'layout', count: 4 }] : [];
  return meetingFrom(said.map(([person, start, c]) => ({ person, start, clip: c })), { mics: 4, events, bleedDb });
}
/**
 * fourMicRoom() in numbers: its lines, how many on each mic, and the time the fourth mic can be away without its
 * person saying a word (the first turn ends at 8.3 s, the third at 19.0 s, the fourth person starts at 20 s).
 */
export const FOUR_MIC_ROOM = { lines: 7, perMic: [2, 1, 2, 2], away: [8.7, 19.3] as [from: number, to: number] };

function finishMeeting(m) {
  const layouts = m.events.filter((e) => e.type === 'layout');
  m.gaps = layouts.map((e) => [e.t, e.t + GAP]);
  m.chunks = Math.ceil(m.length / STEP);
  /** How many mics the page sends at meeting time t. */
  m.countAt = (t) => layouts.reduce((n, e) => (e.t <= t ? e.count : n), m.mics);
  m.inGap = (t) => m.gaps.some(([a, b]) => t >= a - 1e-9 && t < b - 1e-9);
  m.dropped = (mic, t) => m.dropouts.some((d) => d.mic === mic && t >= d.start && t < d.end);
  /** Session time (the server's clock: the audio it received) at meeting time t. */
  m.toSession = (t) => t - m.gaps.reduce((sum, [a, b]) => sum + Math.max(0, Math.min(t, b) - a), 0);
  m.noiseAt = (t) => {
    for (const r of m.ramps) {
      if (t < r.start || t >= r.end + 60) continue;
      return 12 * Math.min(1, (t - r.start) / 60, (r.end + 60 - t) / 60);
    }
    return 0;
  };
  m.speakerOn = (t) => m.speaker.some((s) => t >= s.start && t < s.end);
  // A person whose own mic is missing or silent can be heard on another mic; those utterances may go anywhere.
  const missing = (u) => {
    for (let t = u.start; t <= u.end + 0.2; t += 0.1) if (m.countAt(t) <= u.home || m.inGap(t) || m.dropped(u.home, t)) return true;
    return false;
  };
  for (const u of m.utterances) {
    u.orphan = missing(u);
    u.solo = !m.utterances.some((o) => o !== u && o.person !== u.person && Math.min(o.end, u.end) - Math.max(o.start, u.start) > 0.3);
  }
  return m;
}

/** The ground truth as the server sees it: per utterance, its time on each mic in session seconds. */
export function truth(m) {
  return m.utterances.map((u) => ({
    ...u,
    at: MICS.slice(0, m.mics).map(({ lag }) => [m.toSession(u.start) + lag, m.toSession(u.end) + lag]),
  }));
}

/** Session times of the blocks, for judge(). */
export const sessionBlocks = (m) => m.blocks.map((b) => ({ name: b.name, start: m.toSession(b.start), end: m.toSession(b.end) }));

// ---------- playing it ----------

/**
 * Plays a meeting 100 ms at a time, as the page sends it: frame(i) for i = 0, 1, 2… in order returns the ArrayBuffer
 * (Uint32 mic count, then each mic's samples) or null while the page reopens its capture.
 */
export class Room {
  m: any; // the meeting (meeting(), meetingFrom())
  next: number;
  active: any[];
  nextTransient: number;
  activeTransients: any[];
  noise: (() => number)[];
  hush: boolean;
  tail: number;

  /** hush: without the mics' own noise, for a room that has it all the time (test/room/). */
  constructor(m: any, { seed = 7, hush = false }: { seed?: number, hush?: boolean } = {}) {
    this.m = m;
    this.hush = hush;
    this.next = 0;
    this.active = [];
    this.nextTransient = 0;
    this.activeTransients = [];
    const rngs = MICS.map((_, i) => random(seed * 101 + i));
    this.noise = rngs.map((rng) => () => rng() * 2 - 1);
    this.tail = Math.round((0.1 + Math.max(...MICS.map((x) => x.lag)) + SPEAKER_LAG) * SR);
  }

  frame(i) {
    const { m } = this;
    const t = i * STEP;
    if (m.inGap(t)) return null;
    const count = m.countAt(t);
    const a = i * CHUNK;
    while (this.next < m.utterances.length && Math.round(m.utterances[this.next].start * SR) < a + CHUNK) this.active.push(m.utterances[this.next++]);
    this.active = this.active.filter((u) => Math.round(u.start * SR) + u.clip.roomed.length + this.tail > a);
    while (this.nextTransient < m.transients.length && Math.round(m.transients[this.nextTransient].start * SR) < a + CHUNK) this.activeTransients.push(m.transients[this.nextTransient++]);
    this.activeTransients = this.activeTransients.filter((x) => Math.round(x.start * SR) + x.samples.length + this.tail > a);
    const buffer = new ArrayBuffer(4 + count * CHUNK * 4);
    new Uint32Array(buffer, 0, 1)[0] = count;
    const out = new Float32Array(buffer, 4);
    const places = m.places ?? PLACES[m.mics];
    const speakerGain = m.speakerOn(t) ? 10 ** (SPEAKER_DB / 20) : 0;
    const speakerLag = Math.round(SPEAKER_LAG * SR);
    for (let mic = 0; mic < count; mic++) {
      const o = out.subarray(mic * CHUNK, (mic + 1) * CHUNK);
      const { lag, gainDb, noiseDb } = MICS[mic];
      const amp = this.hush ? 0 : 10 ** ((noiseDb + m.noiseAt(t)) / 20) * Math.sqrt(3);
      const noise = this.noise[mic];
      for (let k = 0; k < CHUNK; k++) o[k] = noise() * amp;
      if (m.dropped(mic, t)) {
        o.fill(0);
        continue;
      }
      const shift = a - Math.round(lag * SR);
      for (const u of this.active) {
        const g = 10 ** (places[u.person][mic] / 20);
        const src = g >= 0.5 ? u.clip.samples : u.clip.roomed; // near: the voice itself; farther: through the room
        const s0 = Math.round(u.start * SR);
        for (let k = 0; k < CHUNK; k++) {
          const idx = shift + k - s0;
          if (idx >= 0 && idx < src.length) o[k] += g * src[idx];
          if (speakerGain && idx - speakerLag >= 0 && idx - speakerLag < u.clip.roomed.length) o[k] += speakerGain * u.clip.roomed[idx - speakerLag];
        }
      }
      for (const x of this.activeTransients) {
        const s0 = Math.round(x.start * SR);
        for (let k = 0; k < CHUNK; k++) {
          const idx = shift + k - s0;
          if (idx >= 0 && idx < x.samples.length) o[k] += x.gains[mic] * x.samples[idx];
        }
      }
      const gain = 10 ** (gainDb / 20);
      if (gain !== 1) for (let k = 0; k < CHUNK; k++) o[k] *= gain;
    }
    return buffer;
  }

  /** The whole meeting as one Float32Array per mic (for WAV files: the fake mics, replays). */
  static render(m: any, opts?: { seed?: number, hush?: boolean }) {
    const r = new Room(m, opts);
    const out = Array.from({ length: m.mics }, () => new Float32Array(m.chunks * CHUNK));
    for (let i = 0; i < m.chunks; i++) {
      const buffer = r.frame(i);
      if (!buffer) continue;
      const count = new Uint32Array(buffer, 0, 1)[0];
      const samples = new Float32Array(buffer, 4);
      for (let mic = 0; mic < count; mic++) out[mic].set(samples.subarray(mic * CHUNK, (mic + 1) * CHUNK), i * CHUNK);
    }
    return out;
  }
}

/**
 * Play a meeting to a server as the page does (/ws?mics, a frame every 100 ms, at `speed` × real time), press Stop
 * and wait for every sentence that started: for a check of a few sentences (the stress tier has its own player, which
 * also probes the server). url: server.ws('?mics'). Returns the lines with text ({ mic 0…, start, end, text, ms }),
 * every message, the audio sent to each mic in seconds, and whether a sentence never came back.
 */
export async function playMeeting(url: string, m: any, { speed = 4, saveAudio = false, waitMs = 60000 }: { speed?: number, saveAudio?: boolean, waitMs?: number } = {}) {
  const ws = new WebSocket(url);
  const msgs: any[] = [];
  const started = new Set<number>();
  const done = new Set<number>();
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    msgs.push(msg);
    if (msg.type === 'vad' && msg.speaking) started.add(msg.id);
    if (msg.type === 'final') done.add(msg.id);
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  for (const t0 = Date.now(); !msgs.some((x) => x.type === 'status' && x.state === 'ready');) {
    if (Date.now() - t0 > 600000) throw new Error('server not ready');
    await wait(50);
  }
  ws.send(JSON.stringify({ type: 'options', saveAudio }));
  const room = new Room(m);
  const sentSec = MICS.map(() => 0);
  const t0 = performance.now();
  let listed = 0; // the mics of the device list sent last
  for (let i = 0; i < m.chunks && ws.readyState === WebSocket.OPEN; i++) {
    const frame = room.frame(i); // none while the page reopens its capture
    if (frame) {
      const count = new Uint32Array(frame, 0, 1)[0];
      // As the page does before every capture's first audio: which device each mic holds (the room's mics are 0, 1, 2…).
      if (count !== listed) ws.send(JSON.stringify({ type: 'devices', mics: Array.from({ length: (listed = count) }, (_, mic) => mic) }));
      ws.send(frame);
      for (let mic = 0; mic < count; mic++) sentSec[mic] += STEP;
    }
    const ahead = t0 + ((i + 1) * 100) / speed - performance.now();
    if (ahead > 3) await wait(ahead);
  }
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'flush' })); // Stop
  const t1 = Date.now();
  while (ws.readyState === WebSocket.OPEN && Date.now() - t1 < waitMs && [...started].some((id) => !done.has(id))) await wait(50);
  await wait(300);
  const timedOut = [...started].some((id) => !done.has(id));
  await new Promise<void>((resolve) => (ws.readyState === WebSocket.CLOSED ? resolve() : (ws.once('close', () => resolve()), ws.close())));
  const finals = msgs.filter((x) => x.type === 'final' && x.text).map((x) => ({ ...x, mic: (x.mic ?? 0) as number, start: x.start as number, end: x.end as number, text: x.text as string }));
  return { finals, msgs, sentSec, timedOut };
}

// ---------- judging ----------

const overlap = (a0, a1, b0, b1) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));

/**
 * A short room's lines ({ mic, start, end, text }) against what was said there, for a check that asks "is every line
 * on its speaker's mic" of a handful of sentences. Stricter than judge(), which is made for hours of meeting:
 * - judge()'s verdict of each line: a line in the time of another mic's person, or with that person's words, is
 *   wrong; one in nobody's time, or on a mic the room does not have, is a phantom;
 * - a line may not carry more than a second of other people's speech while its own mic's person says nothing (a mic
 *   that takes what it overhears for its own, or glues it to its person's sentence); what someone says while their
 *   own mic is away may be on any mic, so it is not counted;
 * - no sentence on two mics;
 * - every utterance whose own mic was there is covered by that mic's lines for at least half of its time.
 * By time and mic, so the words may be a stand-in model's; real words are judged as well.
 */
export function seats(m: any, lines: { mic: number, start: number, end: number, text: string }[]) {
  const items = truth(m);
  const j = judge(items, lines);
  const unheard = items.filter((u) => {
    if (u.orphan) return false;
    const [s, e] = u.at[u.home];
    return lines.filter((l) => l.mic === u.home).reduce((sum, l) => sum + overlap(l.start, l.end, s, e), 0) < 0.5 * (e - s);
  });
  /** Seconds of the line in which someone else talks (their own mic there) and the line's own person does not. */
  const overheard = (l: { mic: number, start: number, end: number }) => {
    const talking = (t: number, own: boolean) => items.some((u) => (u.home === l.mic) === own && (own || !u.orphan) && u.at[l.mic] && t >= u.at[l.mic][0] && t < u.at[l.mic][1]);
    let sec = 0;
    for (let t = l.start; t < l.end; t += 0.05) if (talking(t, false) && !talking(t, true)) sec += 0.05;
    return sec;
  };
  const verdicts = j.lines.map((l) => ({ ...l, overheard: l.kind === 'ok' ? overheard(l) : 0 })).map((l) => ({ ...l, kind: l.kind === 'ok' && l.overheard > 1 ? 'overheard' : l.kind }));
  const bad = verdicts.filter((l) => l.kind !== 'ok');
  const perMic = Array.from({ length: m.mics }, (_, mic) => lines.filter((l) => l.mic === mic).length);
  const words = [...verdicts].sort((a, b) => a.start - b.start)
    .map((l) => `mic${l.mic + 1} ${l.start.toFixed(1)}–${l.end.toFixed(1)} s${l.kind === 'ok' ? '' : l.kind === 'overheard' ? ` (${l.overheard.toFixed(1)} s of other people)` : ` (${l.kind})`}`);
  return {
    ok: !bad.length && !j.both.length && !unheard.length,
    perMic,
    bad: bad.length,
    both: j.both.length,
    unheard: unheard.length,
    detail: `${words.join(' | ') || 'no lines'}${j.both.length ? `; ${j.both.length} sentence(s) on two mics` : ''}`
      + `${unheard.length ? `; not heard on their own mic: ${unheard.map((u) => `person ${u.person + 1} at ${u.start.toFixed(1)} s`).join(', ')}` : ''}`,
  };
}
const median = (xs) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)] : NaN);
export const quantile = (xs, p) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(p * (xs.length - 1))] : NaN);

/**
 * Memory after warm-up (#48), from samples [{ at (seconds), value }]: the low point (10th percentile) and the median of
 * the first and of the last 30 minutes, and the peak. A leak raises the floor memory falls back to, and everything
 * above it; a rise that comes back down (a model's buffers, a late garbage collection) does not. (A straight line
 * through the samples read such a hump as growth.) A dip is no floor either: three minutes at 126 MB in a soak that
 * otherwise stayed at 210 MB made a low point 82 MB under the last one (2026-11-08), so memory has risen only when
 * the low point and the median both did. Shorter runs use a third of the time after warm-up for each window.
 *   growth: last low point − first; midGrowth: last median − first; rise: the smaller of the two, what is judged;
 *   perHour: rise per hour between the windows' middles, spread over at least 2 h: in the 3-mic meeting the windows'
 *   middles are 1 h apart, and on the same product code its rise was −5 MB (2026-11-11) and +15 MB (2026-11-15), so
 *   one step there is no rate (TESTING.md §14.5 #25); peakOver: the highest sample above the first window's median;
 *   end: the median of the last 10 minutes; back: end above the first window's median, how far memory came back
 *   down after its peak; span: hours after warm-up.
 */
export function memoryCheck(samples, warmSec) {
  const s = samples.filter((x) => x.at >= warmSec && Number.isFinite(x.value));
  if (s.length < 6) return { from: NaN, to: NaN, fromMid: NaN, toMid: NaN, growth: NaN, midGrowth: NaN, rise: NaN, perHour: NaN, peak: NaN, peakOver: NaN, end: NaN, back: NaN, span: 0 };
  const [t0, t1] = [s[0].at, s.at(-1).at];
  const w = Math.min(1800, (t1 - t0) / 3);
  const first = s.filter((x) => x.at <= t0 + w).map((x) => x.value);
  const last = s.filter((x) => x.at >= t1 - w).map((x) => x.value);
  const [from, to] = [quantile(first, 0.1), quantile(last, 0.1)];
  const [fromMid, toMid] = [median(first), median(last)];
  const rise = Math.min(to - from, toMid - fromMid);
  const peak = Math.max(...s.map((x) => x.value));
  const end = median(s.filter((x) => x.at >= t1 - 600).map((x) => x.value));
  return { from, to, fromMid, toMid, growth: to - from, midGrowth: toMid - fromMid, rise, perHour: rise / Math.max(2, (t1 - t0 - w) / 3600), peak, peakOver: peak - fromMid, end, back: end - fromMid, span: (t1 - t0) / 3600 };
}

/**
 * The limits for the server's memory over a long meeting (STRESS-MEET-08, -MIC3-02, -SOAK-06; #48): after warm-up it
 * may rise ≤ 50 MB, and ≤ 10 MB per hour once an hour or more is judged; its peak may be ≤ 400 MB above the first
 * 30 minutes' median, and memory must come back down after it: the median of the last 10 minutes ≤ 50 MB above
 * that of the first 30 (TESTING.md §14.5 #25: a fixed 200 MB failed the meeting in every run since 2026-11-09, on
 * the native burst while the presentation's 20 s pieces are transcribed, which is gone minutes later). `mem` is
 * memoryCheck() of its samples.
 */
export const serverMemoryOk = (mem: ReturnType<typeof memoryCheck>) => mem.rise <= 50 && (mem.span < 1 || mem.perHour <= 10) && mem.peakOver <= 400 && mem.back <= 50;

/** memoryCheck() in words, for a check's detail. */
export const memoryWords = (mem: ReturnType<typeof memoryCheck>) => {
  const n = (x: number, d = 0) => (Number.isFinite(x) ? x.toFixed(d) : '—');
  return `low point ${n(mem.from)} → ${n(mem.to)} MB, median ${n(mem.fromMid)} → ${n(mem.toMid)} MB after warm-up (risen ${mem.rise >= 0 ? '+' : ''}${n(mem.rise)} MB, `
    + `${n(mem.perHour, 1)} MB/h over ${n(mem.span, 1)} h); last 10 min ${n(mem.end)} MB (${mem.back >= 0 ? '+' : ''}${n(mem.back)} MB); `
    + `peak ${n(mem.peak)} MB, ${n(mem.peakOver)} MB above the first 30 min`; // last: the callers add what the peak was made of
};

/**
 * Whether the server keeps up to the end of a long meeting (STRESS-MEET-06, -MIC3-02): the end block R′ against the same
 * speech at the start, R, each a judge() group. The delay is the p95 of the solo lines (§14.5 #23): a line said over
 * other speech waits for it by design (D5, §14.5 #11), and with ~6 such lines among a block's 117, the p95 of all lines
 * sits on the edge of that group and moves with a single line (1.69 → 2.78 s on 2026-11-10, while the solo lines went
 * 1.40 → 1.73 s). Model time is the median per sentence.
 */
export const keepsUp = (r: { soloDelayP95: number, modelMs: number }, r2: { soloDelayP95: number, modelMs: number }) =>
  r2.soloDelayP95 <= 1.25 * r.soloDelayP95 + 0.3 && r2.modelMs <= 1.25 * r.modelMs;

/**
 * The worst thermal pressure macOS reported (THERMAL_LEVELS in helpers.ts) in [from, to), from samples
 * { at, level } taken as a group ran (`at` in the group's own unit: session seconds, or ms of the clock); null when
 * none was read (not macOS).
 */
export function heatIn(samples: { at: number, level: number | null }[], from: number, to: number): number | null {
  const xs = samples.filter((x) => x.at >= from && x.at < to && x.level !== null).map((x) => x.level as number);
  return xs.length ? Math.max(...xs) : null;
}

/**
 * Whether macOS slowed the chips (§14.5 #24): heavy thermal pressure or worse. A speed check that fails then is a
 * known limit (◌), since the model took 5–10× longer on the same audio in the heat of 2026-11-11; a check that fails
 * on a Mac that was not heavy still fails, and one that passes passes.
 */
export const heavy = (level: number | null) => level !== null && level >= HEAVY;

/** heatIn()'s level for a check's detail: "; macOS reported heavy thermal pressure …" when heavy(), or nothing. */
export const heatWords = (level: number | null) => (heavy(level) ? `; macOS reported ${THERMAL_LEVELS[level as number] ?? `level ${level}`} thermal pressure (it slows the chips)` : '');

/**
 * Compare a server's final lines ({ mic (0-based), start, end, text, ms?, sentSec? }) with the truth (truth()):
 * each line is ok, phantom (nobody spoke) or wrong (another person's speech); pairs of lines are "both" when two mics
 * kept the same words; each utterance is caught or not (§14.3). An ok line is solo when nobody else spoke during it. groups: [{ name, start, end }] in session seconds
 * (blocks, windows); each gets its own numbers. partials: [{ sentSec }].
 */
export function judge(items: any[], lines: any[], { groups = [], partials = [] }: { groups?: { name: string, start: number, end: number, window?: boolean }[], partials?: { sentSec: number }[] } = {}) {
  const byStart = [...items].sort((a, b) => a.at[0][0] - b.at[0][0]);
  const starts = byStart.map((u) => Math.min(...u.at.map(([s]) => s)));
  const near = (from, to) => {
    let lo = 0;
    let hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (starts[mid] < from - 30) lo = mid + 1;
      else hi = mid;
    }
    const out: any[] = [];
    for (let i = lo; i < starts.length && starts[i] < to + 1; i++) out.push(byStart[i]);
    return out;
  };
  const judged = lines.map((line) => {
    const cands = near(line.start, line.end).filter((u) => u.at[line.mic]);
    const mine = (u) => u.home === line.mic || u.orphan;
    let own = 0;
    let other = 0;
    let bestOwn = 0;
    let bestOther = 0;
    let solo = true;
    for (const u of cands) {
      const [s, e] = u.at[line.mic];
      const o = overlap(line.start, line.end, s, e);
      if (mine(u)) own += o;
      else other += o;
      if (mine(u) && o > 0 && !u.solo) solo = false;
      if (o <= 0 && !(s < line.end + 1 && e > line.start - 1)) continue;
      const { count } = sharedWords(line.text, u.text ?? '');
      if (mine(u)) bestOwn = Math.max(bestOwn, count);
      else bestOther = Math.max(bestOther, count);
    }
    const kind = own + other < 0.2 ? 'phantom' : own < 0.2 || (bestOther >= 3 && bestOther > bestOwn) ? 'wrong' : 'ok';
    // solo: nobody else spoke while this line's own words were said, so it never waited for another mic (#6)
    return { ...line, kind, solo: kind === 'ok' && solo };
  });
  const both: [any, any][] = [];
  const sorted = [...judged].sort((a, b) => a.start - b.start);
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length && sorted[j].start < sorted[i].end; j++) {
      const [a, b] = [sorted[i], sorted[j]];
      if (a.mic === b.mic || overlap(a.start, a.end, b.start, b.end) < 0.5) continue;
      const { count, ratio } = sharedWords(a.text, b.text);
      if (count >= 2 && ratio > 0.5) both.push([a, b]);
    }
  }
  const linesOn = (mic) => sorted.filter((l) => l.mic === mic);
  const perMic = items[0]?.at.map((_, mic) => linesOn(mic)) ?? [];
  const utterances = items.map((u) => {
    const judgedHere = u.text && !u.short && !u.orphan && contentWords(u.text) >= 3;
    if (!judgedHere) return { ...u, judged: false };
    const [s, e] = u.at[u.home];
    const text = perMic[u.home].filter((l) => overlap(l.start, l.end, s - 0.3, e + 0.3) > 0).map((l) => l.text).join(' ');
    const caught = sharedWords(u.text, text).count >= Math.ceil(contentWords(u.text) / 2);
    let offset: number | null = null;
    if (caught && u.solo && u.first) {
      const line = perMic[u.home].filter((l) => overlap(l.start, l.end, s, e) > 0).sort((a, b) => overlap(b.start, b.end, s, e) - overlap(a.start, a.end, s, e))[0];
      if (line && line.start - s > -1 && line.start - s < 0.5) offset = line.start - s;
    }
    return { ...u, judged: true, caught, offset };
  });
  const stats = (from, to, { wer: withWer = true } = {}) => {
    const mid = ([s, e]) => (s + e) / 2; // by the middle, so a sentence on a boundary counts in one part only
    const ls = judged.filter((l) => mid([l.start, l.end]) >= from && mid([l.start, l.end]) < to);
    const us = utterances.filter((u) => mid(u.at[u.home]) >= from && mid(u.at[u.home]) < to);
    const rate = (list) => ({ n: list.length, caught: list.filter((u) => u.caught).length });
    const delays = ls.filter((l) => l.sentSec !== undefined).map((l) => l.sentSec - l.end);
    const soloDelays = ls.filter((l) => l.solo && l.sentSec !== undefined).map((l) => l.sentSec - l.end);
    const wer = !withWer ? [] : perMic.map((_, mic) => {
      const ref = us.filter((u) => u.home === mic && !u.orphan && u.text).sort((a, b) => a.at[mic][0] - b.at[mic][0]).map((u) => u.text).join(' ');
      const hyp = ls.filter((l) => l.mic === mic).sort((a, b) => a.start - b.start).map((l) => l.text).join(' ');
      return ref ? wordErrorRate(ref, hyp, { diacritics: false }) : null;
    });
    return {
      lines: ls.length,
      wrong: ls.filter((l) => l.kind === 'wrong').length,
      phantom: ls.filter((l) => l.kind === 'phantom').length,
      both: both.filter(([a]) => a.start >= from && a.start < to).length,
      solo: rate(us.filter((u) => u.judged && u.solo)),
      overlapped: rate(us.filter((u) => u.judged && !u.solo)),
      wer,
      offset: median(us.map((u) => u.offset).filter((x) => x !== null && x !== undefined)),
      delayP50: quantile(delays, 0.5),
      delayP95: quantile(delays, 0.95),
      soloDelayP95: quantile(soloDelays, 0.95),
      modelMs: median(ls.map((l) => l.ms).filter(Number.isFinite)),
      partials: partials.filter((p) => p.sentSec >= from && p.sentSec < to).length,
    };
  };
  const all = stats(-Infinity, Infinity, { wer: false });
  return { lines: judged, both, utterances, all, groups: groups.map((g) => ({ ...g, ...stats(g.start, g.end) })) };
}

type Heard = { mic: number, start: number, end: number, text: string, delay: number, arrival: number, ms?: number };

/**
 * The lines said over someone else's speech that set a group's p95 (STRESS-SOAK-03, #103), and what each waited for.
 * In each group, judge()'s lines that are not solo, placed by their middle as judge() does, from the slowest down to
 * the one that sets the p95 (quantile()), and at least `least` of them (so the same lines can be compared from one
 * pass of a looped meeting to the next). Each comes with:
 * - own: the utterance it says (the truth's on its mic, the most of its time), which places it in the meeting (`start`,
 *   meeting seconds) and in the loop (`loop`, for loopTruth()'s items);
 * - waited: the other mics' lines over its time, as the server cut them (`others`, also the sentences that got no
 *   text): a line waits for them (D5, `#waiting` in lib/session.ts), so the last of them to end is what it waited
 *   for; each with `before`, the seconds it arrived before this line (negative: after);
 * - said: what the other mics' people really said over this line and over those lines (the truth), so a stretch the
 *   server cut as one sentence, where two turns were said, shows.
 * lines: judge()'s lines, each with `delay` (s) and `arrival` (ms); others: lines of any mic, each with `delay` and
 * `arrival`; items: the truth judge() got; groups: [{ name, start, end }] in session seconds.
 */
export function slowOverlapping<L extends Heard & { solo: boolean, kind: string }>(lines: L[], others: (Heard & { empty?: boolean })[], items: any[], groups: { name: string, start: number, end: number }[], { least = 3 } = {}) {
  const mid = (l: { start: number, end: number }) => (l.start + l.end) / 2;
  return groups.map((g) => {
    const over = lines.filter((l) => !l.solo && Number.isFinite(l.delay) && mid(l) >= g.start && mid(l) < g.end).sort((a, b) => b.delay - a.delay);
    const n = over.length;
    const count = n ? Math.max(Math.min(least, n), n - Math.floor(0.95 * (n - 1))) : 0;
    const slow = over.slice(0, count).map((l) => {
      const own = items.filter((u) => (u.home === l.mic || u.orphan) && u.at[l.mic])
        .map((u) => ({ u, o: overlap(l.start, l.end, u.at[l.mic][0], u.at[l.mic][1]) })).filter((x) => x.o > 0).sort((a, b) => b.o - a.o)[0]?.u ?? null;
      const waited = others.filter((o) => o.mic !== l.mic && overlap(l.start, l.end, o.start, o.end) > 0).sort((a, b) => a.start - b.start)
        .map((o) => ({ ...o, before: (l.arrival - o.arrival) / 1000 }));
      const from = Math.min(l.start, ...waited.map((o) => o.start));
      const to = Math.max(l.end, ...waited.map((o) => o.end));
      const said = items.filter((u) => u.home !== l.mic && u.at[u.home] && overlap(from, to, u.at[u.home][0], u.at[u.home][1]) > 0)
        .sort((a, b) => a.at[a.home][0] - b.at[b.home][0]);
      return { ...l, own, waited, said };
    });
    return { name: g.name, start: g.start, end: g.end, n, p95: quantile(over.map((l) => l.delay), 0.95), slow };
  });
}

/**
 * STRESS-SOAK-03's lines said over someone else's speech, judged over the whole soak on screen (#103, TESTING.md §14.5
 * #32): one p95 of every window's lines, against the windows' own. The p95 of a 10-minute window's ~40 such lines is
 * its 3rd-slowest line, and the looped meeting has four lines that wait 10–13.5 s by design (D5), each the same in
 * every pass it waits in; the windows move 3.6 s a pass against the loop, so which window they fall in changes, and a
 * window with three of them failed while every wait was as usual. delays: each window's delays (s) of those lines.
 */
export function overlapAcross(delays: number[][]) {
  const all = delays.flat().filter(Number.isFinite);
  return { p95: quantile(all, 0.95), n: all.length, max: all.length ? Math.max(...all) : NaN, perWindow: delays.map((d) => quantile(d, 0.95)) };
}

/** slowOverlapping() as Markdown, for a report: per group a heading, then each line, what it waited for and what was said. */
export function slowOverlappingMd(groups: ReturnType<typeof slowOverlapping>) {
  const s = (x: number, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : '—');
  const span = (a: number, b: number) => `${s(a)}–${s(b)} s (${s(b - a)} s)`;
  const quote = (text: string, n = 80) => `“${text.length > n ? `${text.slice(0, n - 1)}…` : text}”`;
  return groups.filter((g) => g.n).flatMap((g) => [
    `### ${g.name}: p95 ${s(g.p95)} s over ${g.n} lines`, '',
    ...g.slow.flatMap((l) => [
      `- **${s(l.delay)} s** · mic ${l.mic + 1} · ${span(l.start, l.end)}${l.kind === 'ok' ? '' : ` · ${l.kind}`}${Number.isFinite(l.ms) ? ` · model ${s(l.ms as number, 0)} ms` : ''}`
        + `${l.own ? ` · in the meeting at ${fmt(l.own.start)}${l.own.loop !== undefined ? `, pass ${l.own.loop + 1}` : ''}` : ''} · ${quote(l.text)}`,
      ...(l.waited.length ? l.waited.map((o) => `  - over mic ${o.mic + 1}'s ${o.empty ? 'sentence with no line' : 'line'} ${span(o.start, o.end)}, ending ${o.end >= l.end ? `${s(o.end - l.end)} s after` : `${s(l.end - o.end)} s before`} it; `
        + `arrived ${o.before >= 0 ? `${s(o.before)} s before` : `${s(-o.before)} s after`} it, its own delay ${s(o.delay)} s${Number.isFinite(o.ms) ? `, model ${s(o.ms as number, 0)} ms` : ''}${o.text ? ` · ${quote(o.text, 60)}` : ''}`)
        : ['  - over no line on another mic']),
      ...l.said.map((u) => `  - said by person ${u.person + 1} (mic ${u.home + 1}): ${span(u.at[u.home][0], u.at[u.home][1])} · ${quote(u.text ?? '', 60)}`),
    ]), '',
  ]);
}

/**
 * The lines a connection finished after it dropped (#10, D2): the old connection finishes the sentence it was hearing,
 * so its line is in the .txt but no page ever gets it. A line often holds two or three sentences said one after the
 * other (up to 17 s in the stress run of 2026-11-08), so judging only the page's lines lost the earlier sentences of
 * that line too. txt: the .txt's lines ("[h:mm:ss] Mic N: text"); finals: the lines the page got ({ mic (0-based),
 * start, text }); drops: when the connections dropped (session seconds). Each .txt line no final accounts for (same
 * mic and text, the same second) and with a drop after it is returned as a line to judge, { mic, start, end, text }:
 * from its time to the drop that ended its connection, since no audio reached that connection after it.
 */
export function finishedAfterDrop(txt: string[], finals: { mic: number, start: number, text: string }[], drops: number[]) {
  const unused = [...finals];
  const out: { mic: number, start: number, end: number, text: string }[] = [];
  for (const l of txt) {
    const m = l.match(/^\[(?:(\d+):)?(\d\d):(\d\d)\] (?:Mic (\d): )?(.*)$/);
    if (!m) continue;
    const at = Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    const mic = m[4] ? Number(m[4]) - 1 : 0;
    const text = m[5] as string;
    const i = unused.findIndex((f) => f.mic === mic && f.text === text && Math.abs(Math.floor(f.start) - at) <= 1);
    if (i >= 0) {
      unused.splice(i, 1);
      continue;
    }
    // The .txt has whole seconds: a drop within the line's second may have come before it, so the next one is taken
    // (a longer span only lets the line's own words count for more sentences, never other text).
    const drop = [...drops].sort((a, b) => a - b).find((d) => d >= at + 1);
    if (drop !== undefined) out.push({ mic, start: at, end: drop, text });
  }
  return out;
}

/** 10-minute windows (or `sec`) over a session of `length` seconds. */
export const windows = (length, sec = 600) => Array.from({ length: Math.ceil(length / sec) }, (_, i) => ({ name: `${fmt(i * sec)}–${fmt(Math.min(length, (i + 1) * sec))}`, start: i * sec, end: (i + 1) * sec }));

/**
 * The soak's parts (STRESS-SOAK-02, -03, -09): its 10-minute windows while the page was on screen, then the part with
 * the window hidden as one. The last window on screen ends where the window was hidden: it ran on to its full 10
 * minutes before, so up to 10 minutes of the hidden part were judged as on screen too (#103: "1:30:00–1:30:36" held
 * the lines of 5400–6000 s, 53 of its 59 after 5436 s).
 */
export const soakParts = (length: number, hidden: { from: number, to: number } | null = null) => (hidden
  ? [...windows(hidden.from).map((w) => ({ ...w, end: Math.min(w.end, hidden.from) })), { name: 'hidden', start: hidden.from, end: hidden.to }]
  : windows(length));

export function fmt(sec) {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

const pct = (x) => (Number.isFinite(x) ? `${(x * 100).toFixed(1)} %` : '—');
const num = (x, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : '—');

/** A Markdown table of the groups (blocks or windows). */
export function table(groups: any[], extra: (group: any) => Record<string, unknown> = () => ({})) {
  const rows = groups.map((g) => ({
    Part: g.name,
    Lines: g.lines,
    'Wrong mic': g.wrong,
    'Both mics': g.both,
    Phantom: g.phantom,
    'Solo caught': g.solo.n ? `${g.solo.caught}/${g.solo.n}` : '—',
    'Overlap caught': g.overlapped.n ? `${g.overlapped.caught}/${g.overlapped.n}` : '—',
    WER: g.wer.map((w, mic) => `m${mic + 1} ${pct(w)}`).join(', '),
    'Clock (s)': num(g.offset),
    'Delay p50/p95 (s)': `${num(g.delayP50)} / ${num(g.delayP95)}`,
    'Solo p95 (s)': num(g.soloDelayP95),
    'Model ms': num(g.modelMs, 0),
    'Live guesses': g.partials,
    ...extra(g),
  }));
  if (!rows.length) return '';
  const cols = Object.keys(rows[0]);
  return [`| ${cols.join(' | ')} |`, `|${cols.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${cols.map((c) => r[c]).join(' | ')} |`)].join('\n');
}

/**
 * For a looped meeting (the soak): the meeting time at session time 0 on each mic, from the lines whose words match
 * an utterance (the most common difference, refined by its median). period: the loop's length in seconds.
 */
export function loopOffset(m, lines, mic, period) {
  const ds: number[] = [];
  for (const line of lines.filter((l) => l.mic === mic && contentWords(l.text) >= 4)) {
    for (const u of m.utterances) {
      const { count, ratio } = sharedWords(line.text, u.text ?? '');
      if (count < 3 || ratio < 0.6) continue;
      const d = (((u.start + MICS[mic].lag - (line.start + 0.3)) % period) + period) % period;
      ds.push(d);
    }
  }
  if (!ds.length) return null;
  const bins = new Map();
  for (const d of ds) bins.set(Math.round(d * 4), (bins.get(Math.round(d * 4)) ?? 0) + 1);
  const mode = [...bins.entries()].sort((a, b) => b[1] - a[1])[0][0] / 4;
  return median(ds.filter((d) => Math.abs(d - mode) < 0.5));
}

/** The truth of a looped meeting in session seconds, given each mic's loopOffset(), up to `length` seconds. */
export function loopTruth(m, offsets, length, period) {
  const out: any[] = [];
  for (let k = 0; k * period < length + period; k++) {
    for (const u of m.utterances) {
      const at = offsets.map((off, mic) => [u.start + MICS[mic].lag + k * period - off, u.end + MICS[mic].lag + k * period - off]);
      if (at.every(([s]) => s < -1 || s > length)) continue;
      out.push({ ...u, at, loop: k });
    }
  }
  return out;
}

/**
 * For the soak (§14.5 #24): each mic's loopOffset() in each window (10 minutes), unwrapped next to the soak's own
 * (`global`) and kept within `maxShift` s of it, or the soak's where a window has too few lines to tell. The clock of
 * a looped meeting can move during a run: in the heat of 2026-11-11 the page lost ~1 s of audio in the first hour,
 * its alignment moving from over +0.5 s to −0.3 s, and with one alignment for the whole soak the short replies of its
 * first two passes fell outside their own utterances and were judged on the other mic.
 */
export function windowOffsets(m, lines: { mic: number, start: number, text: string }[], global: (number | null)[], length: number, period: number, { sec = 600, maxShift = 3 } = {}) {
  return windows(length, sec).map((w) => ({
    ...w,
    offsets: global.map((g, mic) => {
      if (g === null) return null;
      const o = loopOffset(m, lines.filter((l) => l.start >= w.start && l.start < w.end), mic, period);
      if (o === null) return g;
      const near = o + Math.round((g - o) / period) * period;
      return Math.abs(near - g) <= maxShift ? near : g;
    }),
  }));
}

/**
 * loopTruth() aligned window by window (windowOffsets()): each utterance is placed in a window by the soak's own
 * alignment (`global`), then timed by that window's offsets, so none is counted twice or lost at a window's edge.
 */
export function loopTruthByWindow(m, global: number[], perWindow: { start: number, end: number, offsets: (number | null)[] }[], length: number, period: number) {
  return loopTruth(m, global, length, period).map((u) => {
    const s = u.at[u.home][0];
    const w = perWindow.find((x) => s >= x.start && s < x.end) ?? (s < 0 ? perWindow[0] : perWindow.at(-1));
    const offs = global.map((g, mic) => w?.offsets[mic] ?? g);
    return { ...u, at: offs.map((off, mic) => [u.start + MICS[mic].lag + u.loop * period - off, u.end + MICS[mic].lag + u.loop * period - off]) };
  });
}

/**
 * STRESS-NET-01's buffered audio (D2): what the page recorded while the server was down, `window` seconds of it, sent
 * on the connection it opened after, judged against a looped meeting. `lines` are that connection's, in its own
 * seconds. Aligned only on the lines before `cut`, the first second at which the connection's clock jumps: a freeze
 * later on it that outlasts the page's 5-minute backlog drops its oldest audio (D3, D6), and the session clock goes on
 * from there with audio that is that much later in the meeting. Aligned across the jump, a mic whose lines come mostly
 * after it takes its offset from there, and the backlog is judged that far off (2026-12-22, `f4fce81`: 45/76).
 */
export function backlogCaught(m, lines: { mic: number, start: number, end: number, text: string }[], window: number, period: number, cut = Infinity) {
  const before = lines.filter((l) => l.start < cut);
  const offsets = [0, 1].map((mic) => loopOffset(m, before, mic, period));
  if (offsets.some((x) => x === null)) return { caught: 0, n: 1, offsets };
  const j = judge(loopTruth(m, offsets, window, period), before.filter((l) => l.start < window + 5), { groups: [{ name: 'backlog', start: 0.5, end: window - 0.5 }] });
  const g = j.groups[0];
  return { caught: g.solo.caught + g.overlapped.caught, n: g.solo.n + g.overlapped.n, offsets };
}
