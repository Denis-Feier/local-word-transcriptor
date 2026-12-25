// The virtual meeting room: what a person with real microphones used to check by hand (TESTING.md §9), done by the real
// desktop app. Its windows are on a screen, its buttons are pressed with a mouse, its microphones and speaker are
// devices of a software sound card (sound.ts), and people talk in the room. Everything takes as long as it does in a
// real room, so a few rooms, each with an app of its own, are held side by side.
//
//   xvfb-run -a -s "-screen 0 3200x1200x24" node test/room/run.ts [--only talking,speaker]     Linux, with PulseAudio
//   node test/room/run.ts                                                a Mac or Windows with virtual cables (cables.ts)
//
// On a Mac and on Windows the rooms with two mics are held, one after the other: the systems' own sound, device lists
// and menus are what is new there. The rooms with a speaker, four mics or a second display are held on Linux only.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { wordErrorRate } from '../../lib/wer.ts';
import { ROOT, SR, concat, loadWav, scratch, silence, sleep, suite } from '../helpers.ts';
import { MICS, Room, fixtureClips, judge, meetingFrom, random, seats, truth } from '../meeting.ts';
import { DesktopApp, ELECTRON, ROOT_ARGS } from './app.ts';
import type { HeardLine } from './app.ts';
import { Cables, micNames } from './cables.ts';
import { SoundCard } from './sound.ts';
import type { Sound } from './sound.ts';

const t = suite('room');
const OUT = process.env.ROOM_OUT;
const LINUX = process.platform === 'linux';
const missing = LINUX ? SoundCard.missing() : Cables.missing();
if (missing) {
  t.skip('ROOM-01', 'the virtual meeting room, all of it', missing);
  t.finish();
  process.exit();
}
const [LONG, MIDDLE, SHORT] = fixtureClips(); // 6.8, 5.7 and 2.5 s of speech
type Clip = typeof LONG;
type Said = [person: number, start: number, clip: Clip];

/** Who is in each room, on what. The names are the ones the app shows. */
const NAMES = ['Ana USB mic', 'Bogdan jack mic', 'Clara wireless mic', 'Dan table mic'];
const SEAT = LINUX ? NAMES : micNames(NAMES);
const LAPTOP = 'Laptop speakers';
const PHONES = 'Ana headphones';
const SPEAKER = 'Room speaker';

const faults: string[] = []; // errors in the pages, and rooms that broke off

interface Venue<Card extends Sound = Sound> {
  app: DesktopApp;
  card: Card;
  dir: string;
}

let opening: Promise<void> = Promise.resolve();
/** Nobody talks before every room is open: an app that starts takes the whole computer for a moment. */
let [open, together] = [0, 0];
const everyRoom = () => until(async () => open >= together, 120000);

let cables: Cables | null = null; // a Mac's or Windows' only set, for one room after the other

/** A room with its own sound and its own desktop app. Rooms that say no other Card need what only Linux has. */
async function venue<Card extends Sound = SoundCard>(name: string, seats: number, hold: (v: Venue<Card>) => Promise<void>, { rate = 48000 } = {}) {
  const dir = scratch(`room-${name}`);
  // One after the other, in the order of the rooms: apps that start in the same second would all find the app's own port
  // free (desktop/port.ts).
  const turn = opening;
  let opened = () => {};
  opening = new Promise((resolve) => (opened = resolve));
  const card: Sound = LINUX ? await SoundCard.start(dir, { rate }) : (cables ??= await Cables.start(scratch('cables')));
  let app: DesktopApp | null = null;
  try {
    for (let seat = 1; seat <= seats; seat++) await card.plugMic(SEAT[seat - 1], seat);
    if (card instanceof SoundCard) {
      await card.plugSpeaker(LAPTOP);
      await card.makeDefault('mic', SEAT[0]);
      await card.makeDefault('speaker', LAPTOP);
    }
    await card.hum(MICS.slice(0, seats).map(({ noiseDb, gainDb }) => noiseDb + gainDb));
    await turn;
    app = await DesktopApp.open(dir, card.env);
    opened();
    open++;
    await everyRoom();
    await hold({ app, card: card as Card, dir });
    // Chromium's own words for what these rooms do on purpose: a speaker is switched off, the app's server quits.
    const errors = app.errors.filter((e) => !(name === 'speaker' && e.startsWith('The AudioContext encountered an error from the audio device')) && !(['windows', 'closing'].includes(name) && e.includes('ERR_CONNECTION_REFUSED')));
    if (errors.length) faults.push(`${name}: ${errors.join(' | ')}`);
  } catch (err: any) {
    if (!app) open++; // the others need not wait for it
    opened();
    faults.push(`${name} stopped: ${err.stack ?? err}`);
  } finally {
    if (OUT) { // what the room looked like at its end, and what its server said: for whoever reads a failure
      fs.mkdirSync(OUT, { recursive: true });
      await app?.page.screenshot({ path: path.join(OUT, `${name}.png`) }).catch(() => {}); // closed by its own test
      if (app) fs.writeFileSync(path.join(OUT, `${name}-server.log`), app.log());
    }
    await app?.close().catch(() => {});
    if (card === cables) for (let seat = 1; seat <= seats; seat++) await card.unplug(SEAT[seat - 1]).catch(() => {}); // the next room plugs in its own
    else card.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Whether it comes true within ms. */
async function until(check: () => Promise<boolean>, ms = 8000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await check()) return true;
  return false;
}

const db = (x: number) => 20 * Math.log10(Math.max(x, 1e-9));
const rms = (x: Float32Array) => Math.sqrt(x.reduce((sum, v) => sum + v * v, 0) / Math.max(1, x.length));
const seconds = (x: number) => Math.round(x * SR);

/**
 * People say this in the room, and the app writes it down: who said what, where, and the lines it became. seats: whose
 * mic is the app's Mic 1, Mic 2… (after one was taken out).
 */
async function talk(v: Venue, said: Said[], { mics = 2, seats: at = [0, 1, 2, 3], bleedDb = null as number | null, again = process.platform === 'darwin' } = {}) {
  const { app, card } = v;
  const [lost, silent] = [await app.missing(), await app.silent()];
  const m = meetingFrom(said.map(([person, start, clip]) => ({ person, start, clip })), { mics, bleedDb });
  const mix = card.mix(Room.render(m, { hush: true }));
  const mark = await app.mark();
  await (await card.play(mix)).done;
  await app.quiet();
  const missing = await app.missing();
  if (missing > 1) console.log(`  ${missing.toFixed(1)} s of sound missing by now`);
  // What never reached the page: the time when nothing came at all, and the most any one mic lost while the others went on.
  const gone = missing - lost + Math.max(...(await app.silent()).map((s, mic) => s - silent[mic]));
  const lines = (await app.since(mark)).map((l) => ({ ...l, mic: at[l.mic], start: l.start - mark.at, end: l.end - mark.at }));
  const placed = seats(m, lines);
  const words = judge(truth(m), lines).all;
  const ok = placed.ok && words.solo.caught === words.solo.n;
  if (!ok) console.log(`  ${placed.detail}; sound lost: ${(await app.lost(mark)).join(', ') || 'none on one mic alone'}, ${gone.toFixed(1)} s in all`);
  // GitHub's virtual Mac stands still for a second now and then, and what was said meanwhile never reaches the page
  // (2026-12-24: 1.1 s gone during ROOM-05). Words nobody heard say nothing about the app, so they are said once more.
  if (!ok && again && gone > 0.5) {
    console.log(`  ${gone.toFixed(1)} s of this talk never reached the page: said once more (${words.solo.caught} of ${words.solo.n} heard)`);
    return talk(v, said, { mics, seats: at, bleedDb, again: false });
  }
  return { m, lines, placed, words, ok, wer: wer(said, lines), detail: `${placed.detail}; ${words.solo.caught} of ${words.solo.n} sentences heard, ${gone.toFixed(1)} s of sound missing` };
}

/** The word error rate of everything said, each mic's words against its person's. */
function wer(said: Said[], lines: HeardLine[]) {
  const of = <T>(all: T[], mic: (x: T) => number, text: (x: T) => string) => [0, 1, 2, 3].map((n) => all.filter((x) => mic(x) === n).map(text).join(' '));
  const [spoken, written] = [of(said, (s) => s[0], (s) => s[2].text), of(lines, (l) => l.mic, (l) => l.text)];
  const errors = spoken.map((text, n) => [wordErrorRate(text, written[n]), text.split(/\s+/).filter(Boolean).length] as const).filter(([, count]) => count);
  return errors.reduce((sum, [e, count]) => sum + e * count, 0) / errors.reduce((sum, [, count]) => sum + count, 0);
}

/** The menu offers this device; a Mac adds how it is connected: "Ana USB mic (Aggregate)". */
const named = (options: string[], name: string) => options.some((option) => option.startsWith(name));
const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
/** The transcript's file says what the page says. */
const filed = async (app: DesktopApp) => same((await app.shown()).map((l) => `${l.mic ? `Mic ${l.mic}: ` : ''}${l.text}`).sort(), [...app.written()].sort());

// ---------- people talking ----------

const talking = () => venue<Sound>('talk', 2, async (v) => {
  const { app } = v;
  await app.pickMic(1, SEAT[0]);
  await app.page.locator('#saveAudio').click();
  await app.start();
  const one = await talk(v, [[0, 1.5, LONG]], { mics: 1 });
  await app.stop();
  const shown = await app.shown();
  t.check('ROOM-01', 'one mic: the text as with one mic, no labels on the page or in the file (HW-01)',
    one.lines.length > 0 && one.wer < 0.2 && shown.every((l) => l.mic === null) && !app.written().some((l) => l.startsWith('Mic ')) && (await filed(app)),
    `${shown.length} lines, ${Math.round(one.wer * 100)} % of the words wrong`);

  await app.page.locator('#clear').click();
  const options = (n: number) => app.page.evaluate<string[]>(`[...document.querySelectorAll('#mics select')[${n - 1}].options].filter((o) => !o.disabled).map((o) => o.text)`);
  const second = await options(2);
  await app.pickMic(2, SEAT[1]);
  const first = await options(1);
  t.check('ROOM-02', 'a mic already in use cannot be picked again in another menu (HW-08)',
    !named(second, SEAT[0]) && named(second, SEAT[1]) && !named(first, SEAT[1]) && named(first, SEAT[0]), `Mic 2 offers ${second.join(', ')}; Mic 1 then ${first.join(', ')}`);

  const began = (await app.mark()).at;
  await app.start();
  const turns = await talk(v, [[0, 1.5, LONG], [1, 9.5, MIDDLE], [0, 16.5, SHORT], [1, 20, SHORT], [0, 23.5, MIDDLE]]);
  t.check('ROOM-03', 'two people in turn, short and long: each line on its own person’s mic, none twice (HW-02, HW-03)', turns.ok && turns.wer < 0.2, `${turns.placed.detail}; ${Math.round(turns.wer * 100)} % of the words wrong`);

  const before = (await app.shown()).length;
  const both = await talk(v, [[0, 1.5, LONG], [1, 2.2, MIDDLE]]);
  const marked = (await app.shown()).slice(before);
  t.check('ROOM-04', 'two people at the same time: both people’s lines, marked as spoken at once (HW-04)',
    both.placed.ok && new Set(marked.map((l) => l.mic)).size === 2 && marked.some((l) => l.overlap && l.mic === 1) && marked.some((l) => l.overlap && l.mic === 2), `${both.placed.detail}; ${marked.filter((l) => l.overlap).length} of ${marked.length} marked`);

  const alone = await talk(v, Array.from({ length: 9 }, (_, i) => [0, 1.5 + Math.floor(i / 3) * 15.6 + [0, 7.05, 13][i % 3], [LONG, MIDDLE, SHORT][i % 3]] as Said));
  t.check('ROOM-05', 'one person for three quarters of a minute without a pause: nothing under the other mic (HW-05)', alone.ok && alone.placed.perMic[1] === 0, `lines per mic ${alone.placed.perMic.join(', ')}; ${alone.ok ? '' : `${alone.detail}; `}${Math.round(alone.wer * 100)} % of the words wrong`);

  // Stop in the middle of both people's sentences.
  const mark = await app.mark();
  const room = await v.card.play(v.card.mix(Room.render(meetingFrom([{ person: 0, start: 0.5, clip: LONG }, { person: 1, start: 0.8, clip: MIDDLE }], { mics: 2 }), { hush: true })));
  await sleep(4000);
  await app.stop();
  room.stop();
  const last = await app.since(mark);
  const recorded = (await app.mark()).at - began;
  const wavs = Object.entries(app.files()).filter(([name]) => /-mic\d\.wav$/.test(name)).map(([, file]) => loadWav(file).length / SR);
  t.check('ROOM-07', 'Stop while both talk: both last sentences are on the page and in the file, and each mic’s audio is saved whole (HW-13)',
    new Set(last.map((l) => l.mic)).size === 2 && (await filed(app)) && wavs.length === 2 && Math.abs(wavs[0] - wavs[1]) < 0.2 && Math.abs(wavs[0] - recorded) < 0.5,
    `${last.map((l) => `mic ${l.mic + 1}: ${l.text}`).join(' | ')}; ${new Set(last.map((l) => l.mic)).size === 2 ? '' : `the server: ${app.log().split('\n').slice(-6).join(' / ')}; `}${wavs.map((x) => x.toFixed(1)).join(' and ')} s of audio, ${recorded.toFixed(1)} s recorded`);
});

/** A noisy room, without and with the browser's noise filter: the meters show what is left of the noise. */
const noisy = () => venue<Sound>('noisy', 2, async (v) => {
  const { app, card } = v;
  await card.hum([-42, -42]); // dBFS: 18 dB under the people
  await app.pickMic(1, SEAT[0]);
  await app.pickMic(2, SEAT[1]);
  await app.start();
  const hold = async () => {
    const said = await talk(v, [[0, 1, LONG], [1, 8.5, MIDDLE], [0, 15, SHORT]]);
    await sleep(3000);
    const meters: number[] = [];
    for (let i = 0; i < 25; i++, await sleep(100)) meters.push((await app.meters())[0]);
    return { said, left: meters.reduce((sum, x) => sum + x, 0) / meters.length };
  };
  const off = await hold();
  await app.page.locator('#noise').click();
  await sleep(1000);
  const on = await hold();
  await app.stop();
  // Judged by all the words together: in this noise the model now and then mishears most of the one short sentence.
  const fine = ({ placed, wer }: typeof off.said) => placed.ok && wer < 0.2;
  t.check('ROOM-06', 'a noisy room, with noise suppression off and on: each line on its own mic both ways, and the filter takes noise away (HW-10)',
    fine(off.said) && fine(on.said) && on.left < off.left - 5,
    `the meter in the noise ${Math.round(off.left)} % off, ${Math.round(on.left)} % on; words wrong ${Math.round(off.said.wer * 100)} % off, ${Math.round(on.said.wer * 100)} % on; off: ${off.said.placed.detail}; on: ${on.said.placed.detail}`);
});

// ---------- mics that come, go and are muted ----------

/** Two mics, one of them unplugged and plugged in again while it records. */
async function comesAndGoes(v: Venue) {
  const { app, card } = v;
  await app.pickMic(1, SEAT[0]);
  await app.pickMic(2, SEAT[1]);
  await app.start();
  await talk(v, [[1, 0.5, SHORT]]);
  await card.unplug(SEAT[1]);
  await app.lookAtDevices();
  const gone = await until(async () => (await app.states())[1] === 'not connected');
  const warned = await app.warning();
  const without = await talk(v, [[0, 0.5, MIDDLE]]);
  await card.plugMic(SEAT[1], 2);
  await app.lookAtDevices();
  const back = await until(async () => (await app.states())[1] === 'listening');
  await sleep(500);
  const again = await talk(v, [[1, 0.5, LONG], [0, 8, SHORT]]);
  t.check('ROOM-08', 'a mic unplugged while recording: said so, the other mic goes on; plugged in again it joins by itself (HW-06, HW-07)',
    gone && warned.includes('not connected') && without.ok && back && again.ok && !(await app.warning()),
    `${warned}; meanwhile ${without.placed.detail}; after it ${again.placed.detail}`);
}

const unplugged = () => venue<Sound>('unplugged', 2, async (v) => {
  await comesAndGoes(v);
  await v.app.stop();
});

/** Who talks at the same time as whom: everyone with everyone, the pairs that used to lose a sentence most both ways round. */
const PAIRS = [[2, 3], [0, 1], [3, 0], [1, 2], [3, 2], [2, 1]];

const devices = () => venue('devices', 4, async (v) => {
  const { app, card } = v;
  await comesAndGoes(v);

  // Mute, with the speaker playing too: a person is cut off in the middle, and is heard again after Unmute.
  await card.plugSpeaker(SPEAKER);
  await app.lookAtDevices();
  await app.pickSpeaker(SPEAKER);
  await sleep(1000);
  const heard = await card.listen(SPEAKER);
  const mark = await app.mark();
  const apart = { mics: 2, bleedDb: 60 };
  const speech = await card.play(card.mix(Room.render(meetingFrom([{ person: 1, start: 0.3, clip: LONG }, { person: 1, start: 7.4, clip: MIDDLE }], apart), { hush: true })));
  await sleep(3300);
  await app.mute(2);
  const mutedAt = performance.now();
  await sleep(2500);
  const [state, meter] = [(await app.states())[1], (await app.meters())[1]];
  await speech.done;
  await app.quiet();
  const cut = await app.since(mark);
  const other = await talk(v, [[0, 0.3, SHORT]], apart);
  const quietWarning = await app.warning(); // muted for more than the 5 s after which a silent mic is warned about
  const unmutedAt = performance.now();
  await app.mute(2);
  const after = await talk(v, [[1, 0.5, MIDDLE]], apart);
  const { samples, from } = await heard.stop();
  const level = (a: number, b: number) => db(rms(samples.subarray(seconds((a - from) / 1000), seconds((b - from) / 1000))));
  const [talked, hushed, spoke] = [level(speech.from + 800, mutedAt - 200), level(mutedAt + 600, speech.from + 12500), level(unmutedAt + 1500, unmutedAt + 5000)];
  t.check('ROOM-09', 'a mic muted in the middle of a sentence: what was said until then is written, then nothing from it in the text, the meter or the speaker; no warning; Unmute brings it back at once (HW-23)',
    cut.length === 1 && cut[0].mic === 1 && state === 'muted' && meter === 0 && hushed < talked - 25 && other.ok && !quietWarning && after.ok && spoke > talked - 6,
    `written before the mute: ${cut.map((l) => l.text).join(' | ')}; muted: meter ${meter}, speaker ${Math.round(talked)} → ${Math.round(hushed)} → ${Math.round(spoke)} dB; then ${other.placed.detail}, ${after.placed.detail}${quietWarning ? `; warning ${quietWarning}` : ''}`);
  await app.pickSpeaker('None');

  // Four people, a mic each, added one by one while it records.
  const buttons = () => app.page.evaluate<string>(`JSON.stringify(['toggle', 'projector', 'openSettings'].map((id) => { const r = document.getElementById(id).getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; }))`);
  const placeOfButtons = await buttons();
  await app.pickMic(3, SEAT[2]);
  await app.pickMic(4, SEAT[3]);
  await until(async () => (await app.states()).filter((s) => s === 'listening').length === 4);
  await sleep(700);
  const menus = await app.page.locator('#mics select').count();
  const four = await talk(v, [[0, 1.5, LONG], [1, 9.5, MIDDLE], [2, 16.5, SHORT], [3, 20, LONG], [0, 28, SHORT]], { mics: 4 });
  const pairs = await talk(v, PAIRS.flatMap(([a, b], i) => [[a, 0.5 + i * 8.5, MIDDLE], [b, 1.1 + i * 8.5, LONG]] as Said[]), { mics: 4 });
  const colours = await app.page.evaluate<string[]>(`[1, 2, 3, 4].map((n) => getComputedStyle([...document.querySelectorAll('#transcript .line[data-mic="' + n + '"] .text')].at(-1)).color)`);
  await app.pickMic(2, 'None');
  await sleep(1000);
  const three = await talk(v, [[2, 0.5, SHORT], [3, 4, MIDDLE], [0, 10.5, SHORT]], { mics: 4, seats: [0, 2, 3] });
  const names = await app.page.evaluate<string[]>(`[...document.querySelectorAll('#mics select')].map((s) => s.selectedOptions[0].text)`);
  t.check('ROOM-10', 'four mics, four people in turn: each line on its own mic and in its colour; one taken out while recording, the others move up and go on; no button moves (HW-24)',
    menus === 4 && four.ok && new Set(colours).size === 4 && three.ok && same(names, [SEAT[0], SEAT[2], SEAT[3], 'Add a microphone']) && (await buttons()) === placeOfButtons && (await filed(app)),
    `${menus} menus; ${four.placed.detail}; colours ${colours.join(' ')}; then ${names.join(', ')}: ${three.placed.detail}`);
  t.check('ROOM-22', 'four mics, two people at the same time, six pairs: every sentence is written under its own mic, whole, and nowhere else',
    pairs.placed.ok, `${2 * PAIRS.length - pairs.placed.unheard} of ${2 * PAIRS.length} under their own mic; ${pairs.placed.detail}`);
  await app.stop();
});

/** An old Bluetooth headset records at 8 kHz during a call. */
const headset = () => venue('headset', 1, async (v) => {
  await v.app.pickMic(1, SEAT[0]);
  await v.app.start();
  const said = await talk(v, [[0, 0.5, LONG]], { mics: 1 });
  const warning = await v.app.warning();
  await v.app.stop();
  t.check('ROOM-11', 'a mic that records at 8 kHz: a warning that its text will be less accurate, and text all the same (HW-09)', warning.includes('8 kHz') && said.lines.length > 0, `${warning}; ${Math.round(said.wer * 100)} % of the words wrong`);
}, { rate: 8000 });

// ---------- the speaker in the room ----------

/**
 * How what came out of a speaker follows what was said: the delay (ms), how much of it is what was said (0–1), and the
 * loudest second copy of it, 60–600 ms later (a talker hears that as an echo of themselves), as a part of the first.
 * Each second of speech is judged alone, and the middle one of the results counts: a busy computer now and then leaves
 * a gap in the sound, after which everything comes later. Compared in one piece, a gap of 80 ms looked like half of the
 * words gone and an echo of the other half (ROOM-12 on GitHub, 2026-12-24); a real echo is there in every second.
 */
function follows(said: Float32Array, saidAt: number, heard: { samples: Float32Array, from: number }) {
  const [LAG, EVERY] = [4, 7]; // 0.25 ms apart, and enough samples; every room of the suite waits for this loop
  const pieces = Array.from({ length: Math.floor(said.length / SR) }, (_, n) => {
    const words = said.subarray(n * SR, (n + 1) * SR);
    const offset = seconds((saidAt - heard.from) / 1000) + n * SR;
    const loud = [0]; // the energy up to each sample, so that a part's is a subtraction
    for (let i = 0; i < SR + words.length; i++) loud.push(loud[i] + (heard.samples[offset + i] ?? 0) ** 2);
    const energy = Math.sqrt(words.reduce((sum, v) => sum + v * v, 0));
    const alike: number[] = [];
    for (let lag = 0; lag < SR; lag += LAG) { // the first second
      let sum = 0;
      for (let i = 0; i < words.length; i += EVERY) sum += words[i] * (heard.samples[offset + lag + i] ?? 0);
      alike.push((EVERY * sum) / (energy * Math.max(1e-6, Math.sqrt(loud[lag + words.length] - loud[lag]))));
    }
    const best = alike.reduce((b, x, at) => (Math.abs(x) > Math.abs(alike[b]) ? at : b), 0);
    const later = alike.slice(best + (0.06 * SR) / LAG, best + (0.6 * SR) / LAG);
    return { delayMs: (best * LAG * 1000) / SR, alike: Math.abs(alike[best]), echo: Math.max(...later.map(Math.abs)) / Math.abs(alike[best]) };
  });
  const middle = (what: (p: typeof pieces[number]) => number) => pieces.map(what).sort((x, y) => x - y)[Math.floor(pieces.length / 2)];
  return { delayMs: Math.round(middle((p) => p.delayMs)), alike: middle((p) => p.alike), echo: middle((p) => p.echo), gaps: pieces.filter((p, i) => i && Math.abs(p.delayMs - pieces[i - 1].delayMs) > 5).length };
}

const speaker = () => venue('speaker', 2, async (v) => {
  const { app, card } = v;
  await card.plugSpeaker(SPEAKER, { heardDb: -18 }); // as the mics of the stress tier's meeting hear it
  await app.lookAtDevices();
  await app.pickMic(1, SEAT[0]);
  await app.pickMic(2, SEAT[1]);
  await app.pickSpeaker(SPEAKER);
  await sleep(1500);
  const [out, laptop, air] = [await card.listen(SPEAKER), await card.listen(LAPTOP), await card.listen('air')];
  await sleep(300);
  const speech = await card.play(card.mix([LONG.samples]));
  let meter = 0;
  for (const t0 = Date.now(); Date.now() - t0 < 5000; await sleep(100)) meter = Math.max(meter, (await app.meters())[0]);
  await speech.done;
  const [played, astray, spoken] = [await out.stop(), await laptop.stop(), await air.stop()];
  const f = follows(LONG.samples, speech.from - 200, played);
  const delay = f.delayMs - follows(LONG.samples, speech.from - 200, spoken).delayMs; // from the air to the speaker
  t.check('ROOM-12', 'the speaker before Start: the person is heard from it at once and without an echo, their meter moves, nothing is transcribed and nothing comes out of the laptop (HW-14)',
    f.alike > 0.5 && delay < 200 && f.echo < 0.4 && meter > 30 && rms(astray.samples) < 1e-5 && !(await app.shown()).length,
    `${delay} ms after they speak, ${Math.round(f.alike * 100)} % alike, second copy ${Math.round(f.echo * 100)} % of the first${f.gaps ? `, ${f.gaps} gap${f.gaps > 1 ? 's' : ''} in the sound` : ''}; meter up to ${Math.round(meter)} %; laptop ${Math.round(db(rms(astray.samples)))} dB`);

  // The same turns three ways: Start pressed while it plays, without it, and turned on while recording.
  const turns: Said[] = [[0, 1, LONG], [1, 9, MIDDLE], [0, 16, SHORT], [1, 19.5, SHORT]];
  await app.start();
  const playing = await talk(v, turns);
  await app.pickSpeaker('None');
  const without = await talk(v, turns);
  await app.pickSpeaker(SPEAKER);
  await sleep(1000);
  const quietPart = await card.listen(SPEAKER);
  await sleep(1500);
  const pause = db(rms((await quietPart.stop()).samples));
  const turnedOn = await talk(v, turns);
  t.check('ROOM-13', 'two mics with the speaker playing into them: each line on its own mic, as accurate as without the speaker, whether the speaker or the recording came first (HW-17, HW-19)',
    playing.ok && without.ok && turnedOn.ok && playing.wer <= without.wer + 0.1 && turnedOn.wer <= without.wer + 0.1, // 2 to 7 % each time in eight runs
    `words wrong: ${Math.round(without.wer * 100)} % without it, ${Math.round(playing.wer * 100)} % with the speaker first, ${Math.round(turnedOn.wer * 100)} % with the recording first: ${[playing, without, turnedOn].filter((x) => !x.ok).map((x) => x.placed.detail).join(' / ') || 'all lines placed'}; the speaker between sentences ${Math.round(pause)} dB`);

  // Switched off and on again while someone talks.
  const long = await card.play(card.mix([concat(LONG.samples, silence(0.3), MIDDLE.samples, silence(0.3), LONG.samples, silence(0.3), MIDDLE.samples)]));
  const elsewhere = await card.listen(LAPTOP);
  await sleep(3000);
  await card.unplug(SPEAKER);
  await app.lookAtDevices();
  const warned = await until(async () => (await app.warning()).includes('not connected'));
  const words = await app.warning();
  await sleep(4000);
  await card.plugSpeaker(SPEAKER, { heardDb: -18 });
  await app.lookAtDevices();
  await until(async () => !(await app.warning()));
  await sleep(700);
  const again = await card.listen(SPEAKER);
  await sleep(3000);
  const backAt = db(rms((await again.stop()).samples));
  const stray = rms((await elsewhere.stop()).samples);
  await long.done;
  await app.stop();
  t.check('ROOM-14', 'the speaker switched off while it plays: said so, and nothing comes out of the laptop instead; switched on again it plays by itself (HW-18)',
    warned && stray < 1e-5 && backAt > -40 && !(await app.warning()), `${words}; laptop ${Math.round(db(stray))} dB; the speaker afterwards ${Math.round(backAt)} dB`);

  // Headphones the computer plays to, taken out just after Start. The recording once ran on that speaker's clock for its
  // first half minute, and stopped with it, without a word.
  await app.pickSpeaker('None');
  await card.plugSpeaker(PHONES);
  await card.makeDefault('speaker', PHONES);
  await app.lookAtDevices();
  await sleep(500);
  await app.start();
  await sleep(1000);
  await card.unplug(PHONES);
  await app.lookAtDevices();
  const goesOn = await talk(v, [[0, 0.5, MIDDLE], [1, 7, SHORT]]);
  const missing = await app.missing();
  await app.stop();
  t.check('ROOM-23', 'the computer’s own speaker or headphones taken out just after Start, with no speaker chosen in the app: the recording goes on, whole',
    goesOn.ok && missing < 0.5 && !(await app.warning()), `${goesOn.placed.detail}; ${missing.toFixed(1)} s of sound missing`);
});

/** A speaker so close to the mics that what it plays comes back louder than it was: it howls. */
const howl = () => venue('howl', 1, async ({ app, card }) => {
  await card.plugSpeaker(SPEAKER, { heardDb: 10 });
  await app.lookAtDevices();
  await app.pickMic(1, SEAT[0]);
  await app.pickSpeaker(SPEAKER);
  await sleep(1000);
  const level = async () => {
    const out = await card.listen(SPEAKER);
    await sleep(1000);
    return db(rms((await out.stop()).samples));
  };
  const speech = await card.play(card.mix([SHORT.samples]));
  await speech.done;
  await sleep(4000);
  const howling = await level();
  const loud = await app.page.locator('#speakerVolume').inputValue();
  await app.setVolume(20);
  await sleep(4000);
  const turnedDown = await level();
  t.check('ROOM-15', 'a speaker too close to the mic howls; turning its volume down stops it (HW-16)', howling > -20 && turnedDown < -45, `at ${loud} % ${Math.round(howling)} dB, then at ${await app.page.locator('#speakerVolume').inputValue()} % ${Math.round(turnedDown)} dB`);
});

// ---------- windows ----------

const menu = (app: DesktopApp, ...labels: string[]) => app.menu(...labels);

const windows = () => venue('windows', 2, async (v) => {
  const { app, card, dir } = v;
  await card.plugSpeaker(SPEAKER);
  await app.lookAtDevices();
  await app.pickMic(1, SEAT[0]);
  await app.pickMic(2, SEAT[1]);
  await app.pickSpeaker(SPEAKER);
  await app.page.locator('header [data-set-theme="sens-light"]').click();
  await app.setVolume(60); // it is 80 at first

  // The projector: a second display. The virtual screen is one wide one, so the app is told that its right half is another.
  await app.app.evaluate(({ screen }) => {
    const [first] = screen.getAllDisplays();
    const half = (x: number, id: number) => ({ ...first, id, bounds: { x, y: 0, width: 1600, height: 1200 }, workArea: { x, y: 0, width: 1600, height: 1200 } });
    screen.getAllDisplays = () => [half(0, first.id), half(1600, first.id + 1)];
  });
  await app.page.locator('#openSettings').click();
  const [captions] = await Promise.all([app.app.waitForEvent('window'), app.page.locator('#openDisplay').click()]);
  await captions.waitForLoadState();
  await app.page.locator('#settingsClose').click();
  const place = await until(() => app.app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('display'));
    return Boolean(win?.isVisible() && win.getBounds().x >= 1600);
  }));
  await app.start();
  const said = await talk(v, [[0, 1, LONG], [1, 8.5, MIDDLE]]);
  const shown = await captions.evaluate<{ mic: string, text: string, colour: string }[]>(`[...document.querySelectorAll('.stage-line')].filter((el) => el.textContent.trim()).map((el) => ({ mic: el.dataset.mic, text: el.textContent.trim(), colour: getComputedStyle(el).color }))`);
  const lines = await app.shown();
  t.check('ROOM-16', 'the caption window opens on the other display and shows both people’s sentences, each in its mic’s colour, while the main window records (HW-12, DESK-04)',
    place && said.ok && same(shown.map((l) => l.text), lines.map((l) => l.text)) && new Set(shown.map((l) => l.colour)).size === 2 && (await app.recording()),
    `${place ? 'on the right-hand display' : 'not on the other display'}; ${shown.map((l) => `mic ${l.mic} ${l.colour}`).join(', ')}; ${said.placed.detail}`);
  const errors: string[] = [];
  await captions.close().catch((err) => errors.push(String(err)));
  await menusAndClosing(v, '60');
});

/** The same app without a speaker or a second display. */
const closing = () => venue<Sound>('closing', 2, async (v) => {
  await v.app.pickMic(1, SEAT[0]);
  await v.app.pickMic(2, SEAT[1]);
  await v.app.page.locator('header [data-set-theme="sens-light"]').click();
  await v.app.start();
  await talk(v, [[0, 1, LONG], [1, 8.5, MIDDLE]]);
  await menusAndClosing(v, '80');
});

/** While it records: its menus, a second launch, quitting, and the next day. volume: the speaker's, as it was set. */
async function menusAndClosing(v: Venue, volume: string) {
  const { app, card, dir } = v;
  // The menus that open a folder or the manual: what the system is asked to open, without opening it.
  await app.app.evaluate(({ shell }) => {
    const asked: string[] = [];
    Object.assign(globalThis, { asked });
    shell.openPath = async (what: string) => (asked.push(what), '');
  });
  await menu(app, 'File', 'Open transcripts folder');
  for (const entry of ['User manual', 'Open logs folder', 'Open models folder', 'Open calibration folder']) await menu(app, 'Help', entry);
  const asked = await app.app.evaluate(() => (globalThis as unknown as { asked: string[] }).asked);
  t.check('ROOM-17', 'File and Help: the transcripts, logs, models and calibration folders and the manual are opened, and they exist (DESK-07, DESK-10)',
    asked.length === 5 && asked.every((what) => fs.existsSync(what)) && /Live-Transcriber-Manual-(RO|EN)\.pdf$/.test(asked[1]), asked.map((what) => path.relative(dir, what)).join(', '));

  // Opened a second time while it runs.
  const second = spawn(ELECTRON, [...ROOT_ARGS, `--user-data-dir=${path.join(dir, 'data')}`, ROOT], { env: app.env, stdio: 'ignore' });
  const left = await Promise.race([new Promise<boolean>((resolve) => second.once('exit', () => resolve(true))), sleep(15000).then(() => false)]);
  if (!left) second.kill();
  const count = await app.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
  t.check('ROOM-18', 'the app opened a second time while it records: the second one leaves, the first goes on (DESK-05)', left && count === 1 && (await app.recording()), `${left ? 'it left' : 'it stayed'}; ${count} window`);

  // Quit in the middle of a sentence.
  const kept = { files: Object.keys(app.files()).length, lines: app.written().length };
  const room = await card.play(card.mix(Room.render(meetingFrom([{ person: 0, start: 0.3, clip: LONG }], { mics: 2 }), { hush: true })));
  await sleep(4000);
  const closed = new Promise<void>((resolve) => app.app.once('close', () => resolve()));
  const t0 = Date.now();
  // Quit in the menu. On a Mac the system presses that entry, not Electron, so the app is told what it would be told.
  const quitting = process.platform === 'darwin' ? app.app.evaluate(({ app: it }) => it.quit()) : menu(app, 'File', 'Quit');
  quitting.catch(() => {}); // it is gone before it can answer
  await Promise.race([closed, sleep(40000)]);
  const took = Date.now() - t0;
  room.stop();
  const lastLine = app.written().slice(kept.lines);
  t.check('ROOM-19', 'the app closed while someone talks: what they had said is the last line of the transcript (DESK-08)',
    // A computer slower than the speech writes sentences from before in this moment too; the last line is the one cut off.
    Boolean(lastLine.at(-1)?.startsWith('Mic 1: bună ziua mă numesc ioana și astăzi') && !lastLine.at(-1)!.includes('carpați')) && took < 30000, `${lastLine.join(' | ') || 'nothing'}; closed after ${(took / 1000).toFixed(1)} s${/ \d+ ms(?=:[^\n]*$)/.exec(app.log().split('\n').findLast((l) => l.startsWith('[final')) ?? '')?.[0].replace(/^/, ', written in') ?? ''}`);

  // Opened again the next day.
  const next = await DesktopApp.open(dir, card.env);
  v.app = next;
  await until(async () => !(await next.page.locator('#mics option', { hasText: 'not connected' }).count())); // until the browser has listed the devices
  const now = await next.page.evaluate<Record<string, unknown>>(`({ theme: document.documentElement.dataset.theme, mics: [...document.querySelectorAll('#mics select')].map((s) => s.selectedOptions[0].text),
    speaker: document.getElementById('speaker').selectedOptions[0].text, volume: document.getElementById('speakerVolume').value, lines: document.querySelectorAll('#transcript .line').length, address: location.host })`);
  await next.start();
  const goesOn = await talk(v, [[1, 0.5, SHORT]]);
  await next.stop();
  t.check('ROOM-20', 'the app opened again: its theme, mics and the speaker’s volume are the ones chosen before, the speaker is off until it is picked again, and it writes into a new file (DESK-12)',
    now.theme === 'sens-light' && (now.mics as string[]).length === 3 && [SEAT[0], SEAT[1], 'Add a microphone'].every((name, i) => (now.mics as string[])[i].startsWith(name)) && now.speaker === 'None' && now.volume === volume && now.lines === 0 && goesOn.ok && Object.keys(next.files()).length === kept.files + 1,
    `${JSON.stringify(now)}; ${goesOn.placed.detail}`);
  await next.close();
}

// ---------- a meeting of an hour ----------

/** ROOM_MINUTES (60) of two people talking in turn, now and then at once: held on its own (--only hour), every night (nightly.yml). */
const hour = () => venue('hour', 2, async (v) => {
  const { app } = v;
  const minutes = Number(process.env.ROOM_MINUTES ?? 60);
  await app.pickMic(1, SEAT[0]);
  await app.pickMic(2, SEAT[1]);
  await app.page.locator('#saveAudio').click();
  await app.start();
  const next = random(Number(process.env.ROOM_SEED ?? Date.now() % 1e6));
  const clips = [LONG, MIDDLE, SHORT];
  // What the app's processes take together, in MB, in the last third of the minutes against the second one: the first is the models and the page filling up.
  const megabytes = () => app.app.evaluate(({ app: it }) => Math.round(it.getAppMetrics().reduce((sum, p) => sum + p.memory.workingSetSize, 0) / 1024));
  const memory: number[] = [];
  const faults: string[] = [];
  const errors: number[] = [];
  let [sentences, wrong, longest] = [0, 0, 0];
  const t0 = Date.now();
  for (let round = 1; Date.now() - t0 < minutes * 60000; round++) {
    const said: Said[] = [];
    for (let at = 0.8, person = next() < 0.5 ? 0 : 1; at < 50; person = next() < 0.75 ? 1 - person : person) {
      const clip = clips[Math.floor(next() * clips.length)];
      said.push([person, at, clip]);
      const length = clip.samples.length / SR;
      if (length > 5 && next() < 0.15) said.push([1 - person, at + 0.7, clips.find((c) => c !== clip) as Clip]); // both at once
      at += Math.max(...said.slice(-2).map(([, start, c]) => start + c.samples.length / SR)) - at + 0.5 + next() * 2;
    }
    const talked = await talk(v, said);
    sentences += said.length;
    wrong += talked.placed.bad + talked.placed.both + talked.placed.unheard;
    errors.push(talked.wer);
    if (!talked.placed.ok) faults.push(`round ${round}: ${talked.detail}`);
    memory.push(await megabytes());
    const asked = performance.now();
    await app.page.locator('#openSettings').click();
    await app.page.locator('#settingsClose').click();
    longest = Math.max(longest, performance.now() - asked);
  }
  const missing = await app.missing();
  await app.stop();
  const mean = (xs: number[]) => xs.reduce((sum, x) => sum + x, 0) / Math.max(1, xs.length);
  const third = Math.ceil(memory.length / 3);
  const [middle, last] = [mean(memory.slice(third, 2 * third)), mean(memory.slice(-third))];
  const shown = await app.shown();
  const whole = await filed(app);
  t.check('ROOM-24', `${minutes} minutes of meeting on two mics (HW-11): at most 1 in 100 sentences is under the wrong mic, doubled or missing; the page and the file have the same lines; no sound is lost; the page answers as fast at the end; memory does not grow`,
    wrong <= Math.max(1, sentences / 100) && whole && missing < 0.5 + minutes / 60 && longest < 3000 && last - middle < 100 && mean(errors) < 0.2,
    `${sentences} sentences, ${shown.length} lines, ${wrong} wrong; ${Math.round(mean(errors) * 100)} % of the words wrong; ${missing.toFixed(1)} s of sound missing; Settings opened and closed in ${Math.round(longest)} ms at most; ${Math.round(middle)} → ${Math.round(last)} MB${whole ? '' : '; the file differs from the page'}${faults.length ? `\n    ${faults.slice(0, 5).join('\n    ')}` : ''}`);
});

// ---------- the rooms, side by side ----------

// Two rounds: more apps than this at once and a computer with four cores falls behind the people talking. The windows
// come first: they need the app's own port, which the first app gets.
// On a Mac and on Windows there is one set of cables, so one room at a time.
const ROUNDS: Record<string, () => Promise<void>>[] = LINUX ? [{ windows, talking, speaker }, { devices, noisy, headset, howl }] : [{ closing }, { talking }, { unplugged }, { noisy }];
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1].split(',') : null;
if (only?.includes('hour')) ROUNDS.push({ hour }); // only when asked for
const nowhere = only?.filter((name) => !ROUNDS.some((round) => name in round)) ?? [];
if (nowhere.length) throw new Error(`no room is called ${nowhere.join(', ')}: ${ROUNDS.flatMap((round) => Object.keys(round)).join(', ')}`); // no test is no pass
for (const round of ROUNDS) {
  const rooms = Object.entries(round).filter(([name]) => !only || only.includes(name));
  [open, together] = [0, rooms.length];
  await Promise.all(rooms.map(([, hold]) => hold()));
}
if (cables) await (cables as Cables).stop();
t.check('ROOM-21', 'no room broke off, and no page had an error', !faults.length, faults.join('\n'));
t.finish();
