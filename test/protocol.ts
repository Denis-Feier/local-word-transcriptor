// The server as the page (and other clients) use it: static files, WebSocket messages, settings, files,
// mic layouts, broken input, startup and shutdown. Starts its own servers (Parakeet 110M by default).
//
//   node test/protocol.ts
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import { ROOT, SR, startServer, speakers, sleep, suite, fakeElevenLabs, pageRoutes, publicFiles, calibrationTake } from './helpers.ts';
import { fmtTime } from '../lib/session.ts';
import { decodeWav } from '../lib/wav.ts';
import { parseMarks } from '../lib/calibrate.ts';
import { calibrationScript } from '../lib/calibration-script.ts';
import { MAX_BYTES } from '../lib/calibration-recording.ts';
import type { TestServer } from '../types/test.ts';
import { FOUR_MIC_ROOM, Room, fourMicRoom, seats } from './meeting.ts';

const t = suite('protocol');
const { A, B } = speakers();

/** A page-like client: framed audio (/ws?mics) unless mono, collects every message. */
async function connect(server: TestServer, { mono = false }: { mono?: boolean } = {}) {
  const ws = new WebSocket(server.ws(mono ? '' : '?mics'));
  const msgs: any[] = []; // the checks below read whatever fields they care about, also ones a message must not have
  ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return {
    ws,
    msgs,
    json: (msg: object) => ws.send(JSON.stringify(msg)),
    /** Send `seconds` of audio, one source per mic from its start (null = silence), faster than real time. */
    async audio(sources: (Float32Array | null)[], seconds: number) {
      for (let i = 0, at = 0; i < seconds * 10; i++) {
        const n = 1600;
        if (mono) ws.send((sources[0] as Float32Array).slice(at, at + n).buffer); // mono: one real source
        else {
          const frame = new Float32Array(1 + sources.length * n);
          new Uint32Array(frame.buffer, 0, 1)[0] = sources.length;
          sources.forEach((src, mic) => src && frame.set(src.subarray(at, at + n), 1 + mic * n));
          ws.send(frame.buffer);
        }
        at += n;
        if (i % 8 === 7) await sleep(100);
      }
    },
    /**
     * Play a room of meeting.ts: its frames as the page sends them (none while it reopens its capture), faster than
     * real time. devices: as the page does, say which device each mic holds before every capture's first audio (the
     * room's mics are devices 0, 1, 2…), here after a few lists that are none, which the server must ignore.
     */
    async room(m: any, { devices = false } = {}) {
      const r = new Room(m);
      let mics = 0;
      for (let i = 0; i < m.chunks; i++) {
        const frame = r.frame(i);
        if (frame && devices && new Uint32Array(frame, 0, 1)[0] !== mics) {
          mics = new Uint32Array(frame, 0, 1)[0];
          for (const list of ['x', [0, 0], [1.5, 2], [], [-1], null, Array.from({ length: mics }, (_, mic) => mic)]) ws.send(JSON.stringify({ type: 'devices', mics: list }));
        }
        if (frame) ws.send(frame);
        if (i % 8 === 7) await sleep(100);
      }
    },
    finals: () => msgs.filter((m) => m.type === 'final' && m.text),
    last: (type: string) => msgs.filter((m) => m.type === type).at(-1),
    close: () => new Promise((r) => (ws.readyState === WebSocket.CLOSED ? r() : (ws.once('close', r as () => void), ws.close()))) as Promise<void>,
  };
}

// ---------- a speaker's calibration: the reading screens' routes (#83, phase 2a) ----------
// First, on a server of their own that needs no model: they only save files.
const cal = await startServer({ until: 'listening' });
const calRan = new Set<string>(); // which of the three got to their check, so a crash fails the others by name
const calCheck: typeof t.check = (id, ...rest) => (calRan.add(id), t.check(id, ...rest));
try {
  const audio = new Float32Array(14 * SR); // 10 s quiet, a "sentence" (a tone) at 10.5–12 s, then quiet
  for (let i = 10.5 * SR; i < 12 * SR; i++) audio[i] = 0.1 * Math.sin(i / 4);
  const marks = [{ id: 'S', start: 0, end: 10 }, { id: 'R1', start: 10, end: 13 }, { id: 'F', start: 13, end: 14 }];
  const own = { Origin: cal.url }; // what the page sends: its own origin
  const save = (body: Float32Array | Uint8Array, { m = marks as object, query = 'name=Ana%20Maria&mixed=1', headers = own as Record<string, string> } = {}) =>
    fetch(`${cal.url}/calibrate/recording?${query}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Marks': JSON.stringify(m), ...headers }, body });
  const files = () => (fs.existsSync(cal.calibration) ? fs.readdirSync(cal.calibration).sort() : []);

  const foreign = await save(audio, { headers: { Origin: 'http://evil.example' } });
  const foreignBody: any = await foreign.json();
  calCheck('PROT-CAL-01', 'POST /calibrate/recording from another website: 403, nothing written',
    foreign.status === 403 && foreignBody.error === 'forbidden' && files().length === 0, `${foreign.status} ${foreignBody.error}; ${files().length} files`);

  const plain: any = await (await fetch(`${cal.url}/calibrate/script`)).json();
  const withMixed: any = await (await fetch(`${cal.url}/calibrate/script?mixed=1`)).json();
  const ids = (x: { items: { id: string }[] }) => x.items.map((i) => i.id).join(' ');
  const ok = await save(audio);
  const saved: any = await ok.json();
  const first = files();
  const wav = first.find((f) => f.endsWith('.wav')) ?? '';
  const header = wav ? fs.readFileSync(path.join(cal.calibration, wav)) : Buffer.alloc(0);
  const decoded = wav ? decodeWav(header) : { sampleRate: 0, samples: new Float32Array(0) };
  const sameAudio = decoded.samples.length === audio.length && decoded.samples.every((x, i) => Math.abs(x - audio[i]) < 2 / 32768);
  const marksFile = first.find((f) => f.endsWith('.marks.json')) ?? '';
  const back = marksFile ? parseMarks(fs.readFileSync(path.join(cal.calibration, marksFile), 'utf8'), calibrationScript({ mixed: true })) : [];
  const stem = wav.replace(/\.wav$/, '');
  const pathsOk = [saved.wav, saved.marks].every((p: string) => fs.existsSync(path.resolve(ROOT, p.replace(/^"|"$/g, ''))));
  // A meeting recording on another connection: the save waits for its Stop.
  const meeting = await connect(cal);
  await meeting.audio([null], 1);
  await sleep(300);
  const busy = await save(audio);
  const busyBody: any = await busy.json();
  const duringMeeting = files().length;
  meeting.json({ type: 'flush' });
  await sleep(300);
  const after = await save(audio, { query: 'name=Ana%20Maria' });
  const afterBody: any = await after.json();
  await meeting.close();
  const firstStill = fs.readFileSync(path.join(cal.calibration, wav)).equals(header);
  calCheck('PROT-CAL-06', 'GET /calibrate/script gives the script (S, R1…R20, F; M1…M10 and E1…E5 with mixed=1) and the 8-minute limit; POST /calibrate/recording saves a 16 kHz mono 16-bit WAV of the body and the marks under calibration/ (named by time and person) and answers where, with the command; 409 while a meeting records, saved again after its Stop, never over the first files',
    plain.silenceSec === 10 && plain.freeTalkSec === 60 && plain.maxSec === 480 && ids(plain) === ['S', ...Array.from({ length: 20 }, (_, i) => `R${i + 1}`), 'F'].join(' ')
      && withMixed.items.length === 37 && withMixed.items.some((i: { id: string; lang: string }) => i.id === 'E1' && i.lang === 'en')
      && ok.status === 200 && first.length === 2 && /^\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d_Ana-Maria$/.test(stem) && first.includes(`${stem}.marks.json`)
      && header.readUInt16LE(22) === 1 && header.readUInt32LE(24) === 16000 && header.readUInt16LE(34) === 16 && sameAudio
      && back.map((m) => `${m.id} ${m.start}-${m.end}`).join(', ') === marks.map((m) => `${m.id} ${m.start}-${m.end}`).join(', ') && back[1].text === calibrationScript()[1].text
      && saved.command === `npm run calibrate -- ${saved.wav} --marks ${saved.marks} --mixed` && pathsOk
      && busy.status === 409 && busyBody.error === 'busy' && duringMeeting === 2
      && after.status === 200 && !afterBody.command.endsWith('--mixed') && files().length === 4 && firstStill
      && !(fs.existsSync(cal.transcripts) && fs.readdirSync(cal.transcripts).some((f) => f.endsWith('.wav'))),
    `script ${plain.items.length}/${withMixed.items.length} items; saved ${ok.status} ${first.join(' ')} (${decoded.sampleRate} Hz, ${decoded.samples.length} samples, same audio: ${sameAudio}); `
      + `command: ${saved.command}; while recording ${busy.status} ${busyBody.error}; after Stop ${after.status}, ${files().length} files`);

  const before = files().length;
  const refusals = {
    unknown: await save(audio, { m: [...marks, { id: 'X1', start: 1, end: 2 }] }),
    noSentence: await save(audio, { m: [marks[0], marks[2]] }),
    pastTheEnd: await save(audio, { m: [marks[0], { id: 'R1', start: 10, end: 20 }] }),
    twice: await save(audio, { m: [...marks, { id: 'R1', start: 12, end: 13 }] }),
    notJson: await save(audio, { headers: { ...own, 'X-Marks': 'R1 10 13' } }),
    oddBody: await save(new Uint8Array(3)),
    empty: await save(new Uint8Array(0)),
  };
  const statuses = Object.entries(refusals).map(([k, r]) => `${k} ${r.status}`);
  // Over 8 minutes: refused from the Content-Length, before the body is read; sent without one, once it passes the limit.
  const tooLong = (chunked: boolean) => new Promise<{ status: number; ms: number }>((resolve) => {
    const t0 = Date.now();
    const req = http.request(`${cal.url}/calibrate/recording`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Marks': JSON.stringify(marks), ...own, ...(chunked ? {} : { 'Content-Length': String(MAX_BYTES + 4) }) },
    }, (res) => {
      res.resume();
      resolve({ status: res.statusCode as number, ms: Date.now() - t0 });
      req.destroy();
    });
    req.on('error', () => {}); // the server closes the connection once it has answered
    setTimeout(() => resolve({ status: 0, ms: Date.now() - t0 }), 10000);
    if (chunked) {
      const piece = Buffer.alloc(1 << 20);
      const send = (left: number): unknown => (left > 0 && !req.destroyed ? req.write(piece, () => send(left - piece.length)) : undefined);
      send(MAX_BYTES + piece.length);
    } else req.write(Buffer.alloc(64 * 1024));
  });
  const declared = await tooLong(false);
  const streamed = await tooLong(true);
  calCheck('PROT-CAL-08', 'POST /calibrate/recording refuses what is not a calibration, writing nothing: 400 for marks the script lacks, none of its sentences, a mark past the end, an item twice, marks that are not JSON, a body that is not Float32 samples; 413 over 8 minutes, before the body is read',
    Object.values(refusals).every((r) => r.status === 400) && declared.status === 413 && declared.ms < 2000 && streamed.status === 413 && files().length === before,
    `${statuses.join(', ')}; over 8 min: ${declared.status} in ${declared.ms} ms, sent without a length ${streamed.status}; ${files().length - before} files written`);
} catch (err: any) {
  for (const id of ['PROT-CAL-01', 'PROT-CAL-06', 'PROT-CAL-08'].filter((id) => !calRan.has(id))) t.check(id, 'the calibration routes\' checks ran', false, err.stack);
} finally {
  await cal.stop();
}

// ---------- the calibration's analysis, and saving it as a profile (step 5 of the per-mic plan) ----------
// On a server whose model is the ElevenLabs stand-in: a cloud model, so the analysis writes out no words (a calibration
// never sends speech off the computer) and needs only the Silero detector. With a local model it is PROT-CAL-07, below.
{
  const fake = await fakeElevenLabs();
  // The room's longest sentence 17 s, not the default: a profile saved from a calibration takes the room's.
  const ana = await startServer({ model: 'elevenlabs-scribe-v2', env: { ELEVENLABS_API_KEY: 'test-key', ELEVENLABS_BASE_URL: fake.url, VAD_MAX_SEGMENT_SEC: '17' } });
  const ran = new Set<string>();
  const check: typeof t.check = (id, ...rest) => (ran.add(id), t.check(id, ...rest));
  try {
    const take = calibrationTake();
    const own = { Origin: ana.url };
    const written = () => [ana.calibration, ana.transcripts].flatMap((dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []));
    /** POST /calibrate as the page sends it; the answer whole: its lines, or the refusal's body. */
    const analyse = async ({ samples = take.samples as Float32Array | Uint8Array, marks = take.marks as object, headers = own as Record<string, string>, query = '' } = {}) => {
      const t0 = Date.now();
      const res = await fetch(`${ana.url}/calibrate${query}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Marks': JSON.stringify(marks), ...headers }, body: samples });
      const text = await res.text();
      const lines: any[] = res.ok ? text.trim().split('\n').map((l) => JSON.parse(l)) : [];
      return { status: res.status, type: res.headers.get('content-type') ?? '', lines, body: res.ok ? null : JSON.parse(text), ms: Date.now() - t0 };
    };
    /**
     * POST /calibrate over a raw request, resolved at its first line: cancel() closes it as the page's Cancel does (a
     * fetch aborted in Node may keep its socket for a while), ended gives every line once the server ends it.
     */
    const running = () => new Promise<{ first: any; cancel: () => void; ended: Promise<any[]> }>((resolve, reject) => {
      const body = Buffer.from(take.samples.buffer, take.samples.byteOffset, take.samples.byteLength);
      const req = http.request(`${ana.url}/calibrate`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Marks': JSON.stringify(take.marks), 'Content-Length': String(body.length), ...own } }, (res) => {
        let text = '';
        let first = false;
        const ended = new Promise<any[]>((done) => res.on('close', () => done(text.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)))));
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          text += chunk;
          if (!first && text.includes('\n')) {
            first = true;
            resolve({ first: JSON.parse(text.slice(0, text.indexOf('\n'))), cancel: () => req.destroy(), ended });
          }
        });
        res.on('error', () => {});
      });
      req.on('error', (err) => reject(err));
      req.end(body);
    });

    // The analysis: progress lines as it goes, then the result.
    const whole = await analyse();
    const lines = whole.lines;
    const start = lines[0];
    const steps = lines.filter((l) => l.type === 'progress');
    const stage = (name: string) => steps.filter((l) => l.stage === name);
    const rising = (xs: any[]) => xs.length > 1 && xs.every((x, i) => x.total === xs[0].total && (i === 0 || x.done >= xs[i - 1].done)) && xs[0].done === 0 && xs.at(-1).done === xs[0].total;
    const result = lines.at(-1);
    const sum = result?.summary;
    const shortRead = calibrationScript().filter((i) => i.kind === 'read' && i.short).length;
    const atOk = sum && Date.parse(sum.at) > Date.now() - 120000 && Date.parse(sum.at) <= Date.now();
    const toCloud = fake.connections.reduce((n, x) => n + x.audio.length, 0); // what the ElevenLabs stand-in heard (it may hold a connection open, ready)
    check('PROT-CAL-02', 'POST /calibrate analyses a whole take (20 sentences, a minute of talk) and answers line by line (application/x-ndjson): the start (no model, the room\'s model a cloud one), the detector\'s and the 297 settings\' progress, each counting up to its total, then one result; the summary: the room\'s settings suit this clean take (nothing cut, run together or missed), 20 read and the script\'s short replies, no words measured (WER none, nothing written out, "cloud-model" among the findings), the levels near the take\'s (noise at −60 dBFS) and when; the ElevenLabs stand-in heard no audio; nothing written in the calibration or transcripts folder',
      whole.status === 200 && whole.type.startsWith('application/x-ndjson') && start?.type === 'start' && start.model === null && start.cloud === true
        && [...new Set(steps.map((l) => l.stage))].join() === 'detect,replay' && rising(stage('detect')) && rising(stage('replay')) && stage('replay')[0].total === 297
        && result?.type === 'result' && lines.filter((l) => l.type === 'result' || l.type === 'error').length === 1
        && sum.verdict === 'room' && sum.findings.some((f: any) => f.code === 'room-suits') && Object.values(sum.counts.room).every((n) => n === 0) && JSON.stringify(sum.pick) === JSON.stringify(sum.room)
        && Object.keys(sum.pick).join() === 'vadThreshold,silenceMs,minSpeechMs' && sum.read === 20 && sum.shortRead === shortRead
        && sum.tried === 297 && sum.transcribed === 0 && sum.model === null && sum.wer.room === null && sum.wer.pick === null && sum.language === null
        && sum.findings.some((f: any) => f.code === 'cloud-model') && !sum.findings.some((f: any) => f.code === 'no-model')
        && sum.levels.noiseDb > -64 && sum.levels.noiseDb < -56 && sum.levels.speechAboveNoiseDb > 20 && atOk && JSON.stringify(result).length < 4096
        && written().length === 0 && /Calibration analysed in/.test(ana.log()) && toCloud === 0,
      `${whole.status} ${whole.type} in ${whole.ms} ms; the ElevenLabs stand-in heard ${(toCloud / SR).toFixed(1)} s (${fake.connections.length} connections); ${lines.length} lines: start ${JSON.stringify(start)}, ${steps.length} progress (${stage('detect').length} detect to ${stage('detect').at(-1)?.done}/${stage('detect').at(-1)?.total}, ${stage('replay').length} replay to ${stage('replay').at(-1)?.done}/${stage('replay').at(-1)?.total}), then ${result?.type}; `
        + `${sum?.verdict}, pick ${JSON.stringify(sum?.pick)}, room counts ${JSON.stringify(sum?.counts?.room)}, read ${sum?.read} (${sum?.shortRead} short), wer ${JSON.stringify(sum?.wer)}, findings ${sum?.findings?.map((f: any) => f.code).join(' ')}, levels ${JSON.stringify(sum?.levels)}; ${JSON.stringify(result).length} bytes; ${written().length} files written`);

    // What it refuses, before analysing anything.
    const tooFew = calibrationTake({ read: 14 });
    const shortTalk = calibrationTake({ talkSec: 20 });
    const refused = {
      foreign: await analyse({ samples: new Float32Array(SR), headers: { Origin: 'http://evil.example' } }), // answered at once, the connection closed: a short body
      fourteen: await analyse({ samples: tooFew.samples, marks: tooFew.marks }),
      talk20: await analyse({ samples: shortTalk.samples, marks: shortTalk.marks }),
      unknownMark: await analyse({ marks: [...take.marks, { id: 'X1', start: 1, end: 2 }] }),
      oddBody: await analyse({ samples: new Uint8Array(3) }),
    };
    const declared = await new Promise<number>((resolve) => {
      const req = http.request(`${ana.url}/calibrate`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Marks': JSON.stringify(take.marks), 'Content-Length': String(MAX_BYTES + 4), ...own } }, (res) => {
        res.resume();
        resolve(res.statusCode as number);
        req.destroy();
      });
      req.on('error', () => {});
      setTimeout(() => resolve(0), 10000);
      req.write(Buffer.alloc(64 * 1024));
    });
    // A meeting being recorded: refused; and a meeting that starts while it runs stops it with an error line.
    const meeting = await connect(ana);
    await meeting.audio([null], 1);
    await sleep(300);
    const duringMeeting = await analyse();
    meeting.json({ type: 'flush' });
    await sleep(300);
    const late = await running();
    await meeting.audio([null], 1);
    const lateLines = await late.ended;
    meeting.json({ type: 'flush' });
    await sleep(300);
    await meeting.close();
    const analysed = (ana.log().match(/Calibration analysed in/g) ?? []).length;
    const said = (r: { body: any }) => `${r.body?.error}: ${r.body?.message}`;
    check('PROT-CAL-03', 'what POST /calibrate refuses, analysing nothing and writing nothing: another website (403 forbidden); 14 sentences read and 20 s of free talk (422 too-short, saying how many it needs: 15, and 30 s); a mark the script lacks and a body that is not Float32 (400); over 8 minutes (413, before the body is read); a meeting being recorded (409 busy, answered once the whole recording is in: a connection closed under the page\'s upload fails its fetch instead); a meeting that starts while it runs ends it with an error line (busy) and no result',
      refused.foreign.status === 403 && refused.foreign.body.error === 'forbidden'
        && refused.fourteen.status === 422 && refused.fourteen.body.error === 'too-short' && refused.fourteen.body.message === 'Only 14 of the sentences were read: a calibration needs 15.'
        && refused.talk20.status === 422 && refused.talk20.body.error === 'too-short' && refused.talk20.body.message === 'The free talk lasted 20 s: a calibration needs 30 s of it.'
        && refused.unknownMark.status === 400 && refused.oddBody.status === 400 && declared === 413
        && duringMeeting.status === 409 && duringMeeting.body.error === 'busy'
        && late.first.type === 'start' && lateLines.at(-1)?.type === 'error' && lateLines.at(-1)?.code === 'busy' && !lateLines.some((l) => l.type === 'result')
        && analysed === 1 && !fs.existsSync(ana.calibration),
      `another website ${refused.foreign.status} ${refused.foreign.body?.error}; 14 read ${refused.fourteen.status} ${said(refused.fourteen)}; 20 s talk ${refused.talk20.status} ${said(refused.talk20)}; X1 ${refused.unknownMark.status}; 3 bytes ${refused.oddBody.status}; over 8 min ${declared}; `
        + `while a meeting records ${duringMeeting.status} ${duringMeeting.body?.error}; a meeting started mid-way: ${lateLines.map((l) => (l.type === 'progress' ? l.stage[0] : l.type === 'error' ? `error ${l.code}` : l.type)).join(' ')}; ${analysed} analysed in all`);

    // One analysis at a time; Cancel (the request closed) frees it at once.
    const first = await running();
    const second = await analyse();
    const t0 = Date.now();
    first.cancel();
    await first.ended;
    await sleep(50);
    const third = await analyse();
    const freedMs = Date.now() - t0 - third.ms;
    check('PROT-CAL-04', 'one analysis at a time: a second while one runs is refused (409 analysing, not busy, once its recording is in); the first cancelled (its request closed, as the page\'s Cancel does), its answer ends within 3 s, the server says so in its log and a new analysis 50 ms later runs to its result',
      first.first.type === 'start' && second.status === 409 && second.body.error === 'analysing' && third.status === 200 && third.lines.at(-1)?.type === 'result'
        && /Calibration analysis cancelled/.test(ana.log()) && freedMs < 3000,
      `the second ${second.status} ${second.body?.error}; cancelled, its answer ended and the next one started ${freedMs} ms later, then ${third.status} → ${third.lines.at(-1)?.type} (${third.ms} ms); log ${/Calibration analysis cancelled/.test(ana.log()) ? 'says cancelled' : 'silent'}`);

    // Saving it as a profile, given to Mic 2 (or to no mic).
    const page = await connect(ana);
    await sleep(300);
    const saveProfile = (body: unknown, headers: Record<string, string> = own) => fetch(`${ana.url}/calibrate/profile`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) })
      .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) as any }));
    const measured = { at: sum.at, mic: 1, noiseDb: -61.234, speechAboveNoiseDb: 27.46, verdict: sum.verdict, model: null };
    const readJson = (file: string) => {
      try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        return {}; // not written yet: a fresh server has no settings file
      }
    };
    const shared = readJson(ana.settingsFile).micMode ?? 'shared';
    const savedAna = await saveProfile({ name: '  Ana   Pop ', settings: sum.pick, mic: 1, calibration: measured });
    await sleep(300);
    const file1 = readJson(ana.profilesFile);
    const settings1 = readJson(ana.settingsFile);
    const told = page.last('micSettings');
    const anaPop = file1.profiles.find((p: any) => p.id === savedAna.body?.id);
    const noMic = await saveProfile({ name: 'Bogdan', settings: { vadThreshold: 0.3, silenceMs: 99999, minSpeechMs: 200 }, mic: null, calibration: { ...measured, verdict: 'great' } });
    const onlyRecorded = await saveProfile({ name: 'Dana', settings: sum.pick, mic: null, calibration: { ...measured, mic: 2 } }); // recorded on Mic 3, given to none
    const file2 = readJson(ana.profilesFile);
    const settings2 = readJson(ana.settingsFile);
    const bogdan = file2.profiles.find((p: any) => p.id === noMic.body?.id);
    const dana = file2.profiles.find((p: any) => p.id === onlyRecorded.body?.id);
    const big = 'x'.repeat(17 * 1024);
    const bad = {
      taken: await saveProfile({ name: 'ANA POP', settings: sum.pick, mic: null }),
      empty: await saveProfile({ name: '   ', settings: sum.pick, mic: null }),
      long: await saveProfile({ name: 'x'.repeat(61), settings: sum.pick, mic: null }),
      noSettings: await saveProfile({ name: 'Carmen', settings: { vadThreshold: 0.5 }, mic: null }),
      mic4: await saveProfile({ name: 'Carmen', settings: sum.pick, mic: 4 }),
      micHalf: await saveProfile({ name: 'Carmen', settings: sum.pick, mic: 1.5 }),
      notJson: await saveProfile('{"name": "Carmen",'),
      foreign: await saveProfile({ name: 'Carmen', settings: sum.pick, mic: 0 }, { Origin: 'http://evil.example' }),
      tooBig: await saveProfile({ name: 'Carmen', settings: sum.pick, mic: 0, pad: big }),
    };
    const file3 = readJson(ana.profilesFile);
    // The room back to one setting while Mic 1 keeps Bogdan from before; a calibration given to Mic 3 during a meeting
    // turns each mic its own on again, and the answer names the profiles that are back (Mic 1's and Mic 2's).
    page.json({ type: 'assign', mic: 0, profile: noMic.body?.id });
    page.json({ type: 'micMode', mode: 'shared' });
    await sleep(300);
    const sharedAgain = readJson(ana.settingsFile).micMode;
    const meeting2 = await connect(ana);
    await meeting2.audio([null, null], 1);
    const back = await saveProfile({ name: 'Elena', settings: sum.pick, mic: 2, calibration: { ...measured, mic: 2 } });
    await meeting2.audio([null, null], 1);
    await sleep(300);
    const settings4 = readJson(ana.settingsFile);
    const told4 = page.last('micSettings');
    const meetingTold = meeting2.msgs.filter((m) => m.type === 'micSettings').at(-1);
    const again = await saveProfile({ name: 'Florin', settings: sum.pick, mic: 0 }); // each mic its own already: nothing comes back
    meeting2.json({ type: 'flush' });
    await sleep(300);
    const meetingErrors = meeting2.msgs.filter((m) => m.type === 'error').length;
    await meeting2.close();
    await page.close();
    const recent = (at: unknown) => typeof at === 'string' && new Date(at).toISOString() === at && Date.parse(at) > Date.now() - 300000 && Date.parse(at) <= Date.now();
    check('PROT-CAL-05', 'POST /calibrate/profile saves the picked settings as a profile (the name tidied, the room\'s longest sentence, no model of its own) with the calibration rounded to 0.1 dB, gives it to Mic 2 and so turns each mic its own on, in profiles.json and the settings file, and tells the page (micSettings); with no mic it changes no mic, and the calibration keeps the mic it was recorded on; values out of range are brought into it; a calibration not whole is left out; refused, nothing saved: a name taken in other letters, empty or over 60 characters (400 with its code), settings missing, a mic that is not one (4 of 4, 1.5), not JSON (400 bad-request), another website (403), over 16 KB (413); the room\'s longest sentence is the room\'s own (17 s here), created and updated are the same ISO time; the room back to one setting with Mic 1 keeping a profile from before, a profile given to Mic 3 during a meeting turns each mic its own on again and the answer names the profiles that are back (Mic 1\'s and Mic 2\'s), the meeting is told and goes on; once each mic has its own, none are named',
      savedAna.status === 200 && savedAna.body.name === 'Ana Pop' && savedAna.body.mic === 1 && shared === 'shared'
        && anaPop?.name === 'Ana Pop' && anaPop.model === null && anaPop.tuning.vadThreshold === sum.pick.vadThreshold && anaPop.tuning.silenceMs === sum.pick.silenceMs && anaPop.tuning.minSpeechMs === sum.pick.minSpeechMs
        && anaPop.tuning.maxSegmentSec === 17 && recent(anaPop.created) && anaPop.updated === anaPop.created && JSON.stringify(savedAna.body.alsoOwn) === '[]' && JSON.stringify(anaPop.calibration) === JSON.stringify({ ...measured, noiseDb: -61.2, speechAboveNoiseDb: 27.5 })
        && settings1.micMode === 'perMic' && settings1.micProfiles?.[1] === anaPop.id && told?.mode === 'perMic' && told.assign[1] === anaPop.id && told.profiles.some((p: any) => p.id === anaPop.id && p.calibration?.mic === 1)
        && noMic.status === 200 && noMic.body.mic === null && bogdan?.tuning.silenceMs === 3000 && !('calibration' in bogdan) && JSON.stringify(settings2.micProfiles) === JSON.stringify(settings1.micProfiles)
        && onlyRecorded.status === 200 && dana?.calibration?.mic === 2
        && bad.taken.status === 400 && bad.taken.body.error === 'name-taken' && bad.empty.body?.error === 'name-empty' && bad.long.body?.error === 'name-too-long'
        && [bad.noSettings, bad.mic4, bad.micHalf, bad.notJson].every((r) => r.status === 400 && r.body?.error === 'bad-request') && bad.foreign.status === 403 && bad.tooBig.status === 413
        && file3.profiles.length === 3 && !fs.existsSync(ana.calibration)
        && sharedAgain === 'shared' && back.status === 200 && JSON.stringify(back.body.alsoOwn) === JSON.stringify([{ mic: 0, name: 'Bogdan' }, { mic: 1, name: 'Ana Pop' }])
        && settings4.micMode === 'perMic' && settings4.micProfiles?.[0] === bogdan?.id && settings4.micProfiles?.[2] === back.body.id && told4?.mode === 'perMic' && meetingTold?.assign?.[2] === back.body.id
        && meetingErrors === 0 && again.status === 200 && JSON.stringify(again.body.alsoOwn) === '[]',
      `saved ${savedAna.status} ${JSON.stringify(savedAna.body)}: ${JSON.stringify(anaPop)}; settings ${shared} → ${settings1.micMode}, Mic 2 ${settings1.micProfiles?.[1] === anaPop?.id ? 'Ana Pop' : settings1.micProfiles?.[1]}; the page told ${told?.mode}, ${JSON.stringify(told?.assign)}; `
        + `no mic: ${noMic.status}, pause ${bogdan?.tuning.silenceMs} ms, calibration ${bogdan && 'calibration' in bogdan ? 'kept' : 'left out'}; recorded on Mic 3, given to none: calibration on mic ${dana?.calibration?.mic};  refused: ${Object.entries(bad).map(([k, r]) => `${k} ${r.status} ${r.body?.error ?? ''}`).join(', ')}; ${file3.profiles.length} saved; `
        + `back to one setting (${sharedAgain}), given to Mic 3 during a meeting: ${back.status}, back ${JSON.stringify(back.body?.alsoOwn)}, ${settings4.micMode} ${JSON.stringify(settings4.micProfiles)}, the meeting told ${JSON.stringify(meetingTold?.assign)}, ${meetingErrors} errors; once each its own: back ${JSON.stringify(again.body?.alsoOwn)}`);
  } catch (err: any) {
    for (const id of ['PROT-CAL-02', 'PROT-CAL-03', 'PROT-CAL-04', 'PROT-CAL-05'].filter((id) => !ran.has(id))) t.check(id, 'the calibration analysis checks ran', false, err.stack);
  } finally {
    await ana.stop();
    await fake.close();
  }
}

// ---------- per-mic settings and profiles ----------
// On a server of their own that needs no model: the messages, the files, and the voice detection, which runs without one.
const prof = await startServer({ until: 'listening' });
const profRan = new Set<string>(); // which checks got that far, so a crash fails the others by name
const profCheck: typeof t.check = (id, ...rest) => (profRan.add(id), t.check(id, ...rest));
const restartDir = fs.mkdtempSync(path.join(path.dirname(prof.dir), 'prof-restart-'));
try {
  const a = await connect(prof);
  const b = await connect(prof);
  // The heartbeat (D6, #101), heard on both connections while the checks below run: the seconds after connecting.
  const beatFrom = Date.now();
  const beats = [a, b].map((x) => {
    const at: number[] = [];
    x.ws.on('message', (d) => JSON.parse(d.toString()).type === 'heartbeat' && at.push((Date.now() - beatFrom) / 1000));
    return at;
  });
  await sleep(300);
  const first = a.last('micSettings');
  const max = a.last('mics')?.max;
  profCheck('PROT-PROF-01', 'on connect: micSettings with the shared mode (every mic the room\'s settings), one empty slot per mic (MAX_MICS) and no profiles; no profiles.json is written before a profile is made',
    first?.mode === 'shared' && first.assign.length === max && first.assign.every((x: unknown) => x === null) && first.profiles.length === 0 && !fs.existsSync(prof.profilesFile),
    JSON.stringify(first));

  const room = a.last('tuning').values;
  a.json({ type: 'createProfile', name: ' Ana ', tuning: { silenceMs: 3000, vadThreshold: 0.33, crosstalkDb: 3 }, ref: 'r1' });
  await sleep(300);
  const done = a.msgs.find((m) => m.type === 'profileDone' && m.ref === 'r1');
  const ana = b.last('micSettings')?.profiles.find((p: any) => p.name === 'Ana');
  const saved = JSON.parse(fs.readFileSync(prof.profilesFile, 'utf8'));
  b.json({ type: 'createProfile', name: 'ANĂ', ref: 'r2' });
  b.json({ type: 'createProfile', name: '  ', ref: 'r3' });
  await sleep(300);
  const refusals = b.msgs.filter((m) => m.type === 'profileRefused').map((m) => `${m.ref} ${m.code}`);
  profCheck('PROT-PROF-02', 'a new profile: profileDone with its id and ref to the window that asked, the profile in micSettings to every window, its settings those given (in range: 0.33 → 0.35) and the room\'s for the rest, never mic separation; saved in profiles.json; ANĂ (Ana\'s name) or a blank name refused to that window alone, with its ref, nothing saved',
    done?.action === 'create' && ana?.id === done.id && ana.tuning.silenceMs === 3000 && ana.tuning.vadThreshold === 0.35 && ana.tuning.minSpeechMs === room.minSpeechMs
      && ana.tuning.maxSegmentSec === room.maxSegmentSec && !('crosstalkDb' in ana.tuning) && saved.profiles.length === 1 && saved.profiles[0].id === ana.id
      && refusals.join() === 'r2 name-taken,r3 name-empty' && !a.msgs.some((m) => m.type === 'profileRefused') && b.last('micSettings').profiles.length === 1,
    `${JSON.stringify(ana)}; refused: ${refusals.join(', ')}`);

  a.json({ type: 'micMode', mode: 'perMic' });
  a.json({ type: 'assign', mic: 0, profile: ana?.id });
  a.json({ type: 'assign', mic: 1, profile: 'no-such-profile' }); // ignored
  a.json({ type: 'assign', mic: max, profile: ana?.id }); // no such mic: ignored
  a.json({ type: 'micMode', mode: 'loud' }); // ignored
  await sleep(300);
  const assigned = b.last('micSettings');
  const settings = JSON.parse(fs.readFileSync(prof.settingsFile, 'utf8'));
  profCheck('PROT-PROF-03', 'each mic its own: the mode and Mic 1\'s profile go to every window and into the settings file; an unknown profile, a mic past MAX_MICS and an unknown mode change nothing',
    assigned.mode === 'perMic' && assigned.assign[0] === ana?.id && assigned.assign.slice(1).every((x: unknown) => x === null) && assigned.assign.length === max
      && settings.micMode === 'perMic' && settings.micProfiles?.[0] === ana?.id && settings.micProfiles.length === max,
    `${JSON.stringify(assigned.assign)}; settings ${JSON.stringify({ micMode: settings.micMode, micProfiles: settings.micProfiles })}`);
  // For the restart below: these files, with a profile in Mic 2's slot that is not saved any more.
  fs.copyFileSync(prof.profilesFile, path.join(restartDir, 'profiles.json'));
  fs.writeFileSync(path.join(restartDir, 'settings.json'), JSON.stringify({ ...settings, micProfiles: [ana?.id, 'gone'] }));

  // Two people, each saying two sentences 1 s apart (A's has a 1.7 s pause too), one after the other: Mic 1 uses Ana's
  // profile (3 s before a sentence ends), Mic 2 the room's 0.7 s. No model here: the voice detection's start and end
  // of each sentence (vad) are what is counted.
  const said = [A.subarray(0), new Float32Array(SR), B.subarray(0)];
  const join = (parts: Float32Array[]) => {
    const out = new Float32Array(parts.reduce((n, x) => n + x.length, 0));
    parts.reduce((at, x) => (out.set(x, at), at + x.length), 0);
    return out;
  };
  const talk = join(said);
  const gap = new Float32Array(2 * SR);
  const lead = new Float32Array(1.5 * SR);
  const m1 = join([lead, talk, gap, new Float32Array(talk.length + SR)]);
  const m2 = join([lead, new Float32Array(talk.length), gap, talk, new Float32Array(SR)]);
  const seconds = Math.floor(m1.length / SR);
  await a.audio([m1, m2], seconds);
  a.json({ type: 'flush' });
  await sleep(1000);
  const starts = [0, 1].map((mic) => a.msgs.filter((m) => m.type === 'vad' && m.speaking && m.mic === mic).length);
  profCheck('PROT-PROF-04', 'the audio follows each mic\'s settings: Mic 1, on Ana\'s profile (3 s pause), hears its person\'s two sentences as one; Mic 2, on the room\'s settings, as three',
    starts.join() === '1,3', `sentences heard per mic: ${starts.join(', ')}`);

  a.json({ type: 'updateProfile', id: ana?.id, name: 'Ana Pop', tuning: { silenceMs: 1500 }, ref: 'u1' });
  b.json({ type: 'updateProfile', id: 'nope', name: 'X', ref: 'u2' });
  await sleep(300);
  const renamed = b.last('micSettings');
  const pop = renamed.profiles[0];
  const notFound = b.msgs.find((m) => m.type === 'profileRefused' && m.ref === 'u2');
  a.json({ type: 'deleteProfile', id: ana?.id, ref: 'd1' });
  await sleep(300);
  const deleted = b.last('micSettings');
  const afterDelete = JSON.parse(fs.readFileSync(prof.settingsFile, 'utf8'));
  profCheck('PROT-PROF-05', 'renamed and changed: the same id, Mic 1 still on it, the pause changed and the threshold kept; an unknown id refused (not-found); deleted: gone from the list and profiles.json, Mic 1 back on the room\'s settings in every window and the settings file',
    pop.id === ana?.id && pop.name === 'Ana Pop' && pop.tuning.silenceMs === 1500 && pop.tuning.vadThreshold === 0.35 && renamed.assign[0] === ana?.id
      && notFound?.code === 'not-found' && a.msgs.some((m) => m.type === 'profileDone' && m.action === 'delete' && m.ref === 'd1')
      && deleted.profiles.length === 0 && deleted.assign[0] === null && afterDelete.micProfiles[0] === null
      && JSON.parse(fs.readFileSync(prof.profilesFile, 'utf8')).profiles.length === 0,
    `${JSON.stringify(pop)}; unknown id: ${notFound?.code}; after delete ${JSON.stringify(deleted.assign)}`);

  // Profiles follow the device (followDevices in server.ts): the page names each mic's device by its own numbers, and
  // moves the mics after one taken out up. Three profiles on Mics 1–3, devices 0, 1, 2.
  for (const name of ['Unu', 'Doi', 'Trei']) a.json({ type: 'createProfile', name, ref: name });
  await sleep(300);
  const ids = ['Unu', 'Doi', 'Trei'].map((name) => b.last('micSettings').profiles.find((p: any) => p.name === name)?.id);
  ids.forEach((id, mic) => a.json({ type: 'assign', mic, profile: id }));
  const names = (assign: (string | null)[]) => assign.map((id) => b.last('micSettings').profiles.find((p: any) => p.id === id)?.name ?? '–').join(' ');
  const steps: string[] = [];
  const devices = async (mics: unknown) => {
    a.json({ type: 'devices', mics });
    await sleep(300);
    const now = names(b.last('micSettings').assign); // by name while the profiles are there
    steps.push(`${JSON.stringify(mics)} → ${now}`);
    return now;
  };
  const tail = (max as number) > 3 ? ' –'.repeat((max as number) - 3) : '';
  const firstList = await devices([0, 1, 2]); // the first list: the slots stay as saved
  const out = await devices([0, 2]); // Mic 2 taken out: Mic 3 becomes Mic 2
  const back = await devices([0, 2, 1]); // device 1 chosen again, now as Mic 3
  const followed = names(JSON.parse(fs.readFileSync(prof.settingsFile, 'utf8')).micProfiles);
  const none = await devices([0, 0]); // a list that is none (a device twice): by place from here
  const afterNone = await devices([2, 0, 1]); // the next good list is taken as a first one: the places stay
  a.json({ type: 'deleteProfile', id: ids[1] });
  await sleep(300);
  const goneOut = await devices([2, 1]); // Mic 2 (device 0) taken out: device 1, whose profile was deleted, moves up
  const fresh = await connect(prof); // another page numbers its devices its own way: its first list changes nothing
  fresh.json({ type: 'devices', mics: [7, 8] });
  await sleep(300);
  const otherPage = names(b.last('micSettings').assign);
  await fresh.close();
  profCheck('PROT-PROF-07', 'a mic\'s profile follows its device: Mic 2 of three taken out, Mic 3 (now Mic 2) keeps its own and Mic 3\'s place is emptied; the device chosen again gets its own back in its new place, in every window and the settings file; a list that is none, and the good one after it, change nothing; a deleted profile does not come back; another page\'s first list changes nothing',
    firstList === `Unu Doi Trei${tail}` && out === `Unu Trei –${tail}` && back === `Unu Trei Doi${tail}` && followed === back && none === back && afterNone === back
      && goneOut === `Unu – –${tail}` && otherPage === goneOut,
    `${steps.join('; ')}; settings file ${followed}; another page's [7,8] → ${otherPage}`);
  for (const id of [ids[0], ids[2]]) a.json({ type: 'deleteProfile', id });
  await sleep(300);
  await sleep(beatFrom + 11000 - Date.now()); // two heartbeats at least
  const gaps = beats.map((at) => at.slice(1).map((sec, i) => sec - at[i]));
  profCheck('PROT-WS-08', 'every connection gets a heartbeat every 5 s, whatever else goes on, so a page notices a server that stops answering but keeps the connection open (D6)',
    beats.every((at) => at.length >= 2 && at[0] <= 5.5) && gaps.flat().every((gap) => gap >= 4.5 && gap <= 5.5),
    beats.map((at, k) => `connection ${k + 1}: ${at.map((sec) => `${sec.toFixed(1)} s`).join(', ') || 'none'}`).join('; '));
  await a.close();
  await b.close();

  const again = await startServer({ until: 'listening', env: { SETTINGS_FILE: path.join(restartDir, 'settings.json'), PROFILES_FILE: path.join(restartDir, 'profiles.json') } });
  try {
    const c = await connect(again);
    await sleep(300);
    const back = c.last('micSettings');
    profCheck('PROT-PROF-06', 'after a restart: the mode, the profiles and Mic 1\'s profile come back; a slot naming a profile that is not saved any more is the room\'s settings',
      back?.mode === 'perMic' && back.profiles.length === 1 && back.profiles[0].id === ana?.id && back.assign[0] === ana?.id && back.assign[1] === null,
      JSON.stringify({ mode: back?.mode, assign: back?.assign, profiles: back?.profiles.map((p: any) => p.name) }));
    await c.close();
  } finally {
    await again.stop();
  }
} catch (err: any) {
  for (const id of ['PROT-PROF-01', 'PROT-PROF-02', 'PROT-PROF-03', 'PROT-PROF-04', 'PROT-PROF-05', 'PROT-PROF-06', 'PROT-PROF-07', 'PROT-WS-08'].filter((id) => !profRan.has(id))) t.check(id, 'the per-mic settings\' checks ran', false, err.stack);
} finally {
  await prof.stop();
  fs.rmSync(restartDir, { recursive: true, force: true });
}

const server = await startServer();
try {
  // ---------- static files ----------
  const routes = pageRoutes();
  const results = await Promise.all(routes.map(async (r) => {
    const res = await fetch(server.url + r.route);
    return res.status === 200 && res.headers.get('content-type') === r.type;
  }));
  t.check('PROT-STATIC-01', 'every page file is served with its content type', results.every(Boolean) && routes.length >= 7, `${routes.length} routes`);
  const unserved = publicFiles().filter((f) => !routes.some((r) => r.file === f)); // fonts/ too
  t.check('PROT-STATIC-02', 'every file in public/ has a route in server.ts', unserved.length === 0, unserved.join(', '));
  const [missing, post] = await Promise.all([fetch(`${server.url}/nope.js`), fetch(`${server.url}/`, { method: 'POST' })]);
  t.check('PROT-STATIC-03', 'unknown paths and non-GET requests get 404', missing.status === 404 && post.status === 404);
  // What the server's memory is made of, for the stress tests (#48): only with DEBUG, which every test server has.
  const memory = await fetch(`${server.url}/debug/memory`);
  const mem = (memory.status === 200 ? await memory.json() : {}) as Record<string, number>;
  t.check('PROT-MEM-01', 'with DEBUG, /debug/memory says what the server\'s memory is made of, in MB: all of it, V8\'s heap, the memory outside it',
    ['rss', 'heapTotal', 'heapUsed', 'external', 'arrayBuffers'].every((k) => Number.isInteger(mem[k]) && mem[k] >= 0) && mem.heapUsed <= mem.heapTotal && mem.heapTotal < mem.rss,
    `${memory.status} ${JSON.stringify(mem)}`);

  // ---------- connect ----------
  let c = await connect(server);
  await sleep(300);
  const types = c.msgs.map((m) => m.type);
  const status = c.last('status');
  const tuning = c.last('tuning');
  t.check('PROT-WS-01', 'on connect: models, status (ready, detector, language), tuning, mics (up to four, the default)',
    ['models', 'status', 'tuning', 'mics'].every((x) => types.includes(x)) && status.state === 'ready' && status.detector && status.language && c.last('mics').max === 4,
    `${types.join(',')}; detector ${status.detector}; max mics ${c.last('mics')?.max}`);
  t.check('PROT-WS-02', 'the models message lists installed/available models and the active one',
    c.last('models').models.length > 0 && c.last('models').active === 'parakeet-ro-110m' && c.last('models').models.every((m) => 'installed' in m && 'download' in m));
  const listed = c.last('models').models;
  t.check('PROT-WS-06', 'every model in the message carries its tier (recommended/other) and a one-line reason (#28); the recommended ones come first',
    listed.every((m) => ['recommended', 'other'].includes(m.tier) && typeof m.reason === 'string' && m.reason.length > 0)
      && listed.findIndex((m) => m.tier === 'other') > listed.filter((m) => m.tier === 'recommended').length - 1 && listed.some((m) => m.tier === 'recommended'),
    listed.map((m) => `${m.id}: ${m.tier}`).join(', '));
  t.check('PROT-WS-03', 'tuning carries values, defaults and ranges for every slider, including Mic separation',
    ['vadThreshold', 'silenceMs', 'minSpeechMs', 'maxSegmentSec', 'partialEverySec', 'crosstalkDb'].every((k) => k in tuning.values && k in tuning.defaults && k in tuning.ranges));

  // ---------- live settings ----------
  c.json({ type: 'tuning', values: { crosstalkDb: 12, silenceMs: 1000 } });
  await sleep(300);
  const saved = JSON.parse(fs.readFileSync(server.settingsFile, 'utf8'));
  t.check('PROT-TUNE-01', 'a slider change is applied, broadcast and saved', c.last('tuning').values.crosstalkDb === 12 && saved.tuning?.silenceMs === 1000, JSON.stringify(saved.tuning));
  c.json({ type: 'tuning', values: { crosstalkDb: 99, vadThreshold: 'x' } });
  await sleep(300);
  t.check('PROT-TUNE-02', 'out-of-range values are clamped, invalid ones ignored', c.last('tuning').values.crosstalkDb === 20 && c.last('tuning').values.vadThreshold === tuning.values.vadThreshold);
  c.json({ type: 'tuning', reset: true });
  await sleep(300);
  t.check('PROT-TUNE-03', 'Reset to defaults restores every value and forgets the saved ones',
    JSON.stringify(c.last('tuning').values) === JSON.stringify(tuning.defaults) && !JSON.parse(fs.readFileSync(server.settingsFile, 'utf8')).tuning);
  c.json({ type: 'select', id: 'no-such-model' });
  c.json({ type: 'install', id: 'parakeet-ro-110m' }); // already installed: nothing to do
  c.json({ type: 'whatever' });
  await sleep(300);
  t.check('PROT-WS-04', 'unknown model ids, installing an installed model and unknown messages change nothing',
    c.last('status').state === 'ready' && c.last('status').model === 'parakeet-ro-110m' && !c.msgs.some((m) => m.type === 'error'));
  t.check('PROT-CLOUD-01', 'without an ElevenLabs key the cloud model is not offered', !c.last('models').models.some((m) => m.cloud || m.engine === 'elevenlabs'),
    c.last('models').models.map((m) => m.id).join(', '));
  await c.close();

  // ---------- only the app's own page may connect ----------
  const tryOrigin = (origin: string): Promise<string> => new Promise((resolve) => {
    const ws = new WebSocket(server.ws('?mics'), { origin });
    ws.once('open', () => (ws.close(), resolve('open')));
    ws.once('error', (err) => resolve(err.message));
  });
  const [foreign, own] = await Promise.all([tryOrigin('https://example.com'), tryOrigin(server.url)]);
  t.check('PROT-WS-05', 'a WebSocket from another website is refused; the page\'s own origin and clients without one connect',
    /401/.test(foreign) && own === 'open', `example.com: ${foreign}; own page: ${own}`);

  // DNS rebinding: a website whose name was pointed at 127.0.0.1 sends its own name as the Host, and an Origin that
  // matches it. The server listens on this computer only, so it answers only to this computer's names.
  const port = new URL(server.url).port;
  const asNamed = (host: string, pathname = '/') => new Promise<number>((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname, headers: { Host: host } }, (res) => (res.resume(), resolve(res.statusCode as number)));
    req.on('error', () => resolve(0));
  });
  const wsAsNamed = (host: string): Promise<string> => new Promise((resolve) => {
    const ws = new WebSocket(server.ws('?mics'), { headers: { Host: host }, origin: `http://${host}` });
    ws.once('open', () => (ws.close(), resolve('open')));
    ws.once('error', (err) => resolve(err.message));
  });
  const named = {
    page: await asNamed(`rebound.example:${port}`),
    script: await asNamed(`rebound.example:${port}`, '/calibrate/script'),
    ws: await wsAsNamed(`rebound.example:${port}`),
    localhost: await asNamed(`localhost:${port}`),
    loopback: await asNamed(`127.0.0.1:${port}`),
    ipv6: await asNamed(`[::1]:${port}`),
    wsLocalhost: await wsAsNamed(`localhost:${port}`),
  };
  t.check('PROT-WS-07', 'a request that names the server as another website (DNS rebinding: its Host and a matching Origin) is refused, the page, the script route and the WebSocket alike; localhost, 127.0.0.1 and [::1] are served',
    named.page === 403 && named.script === 403 && /401/.test(named.ws) && named.localhost === 200 && named.loopback === 200 && named.ipv6 === 200 && named.wsLocalhost === 'open',
    Object.entries(named).map(([k, v]) => `${k} ${v}`).join(', '));

  // ---------- mic layouts, Stop, files ----------
  c = await connect(server);
  c.json({ type: 'options', saveAudio: true });
  await c.audio([A], 8); // one mic
  await c.audio([A, B], 8); // a second mic joins mid-sentence
  await c.audio([A], 8); // back to one
  c.json({ type: 'flush' }); // Stop
  await sleep(1500);
  const before = c.finals().length;
  c.json({ type: 'flush' }); // Stop again: harmless
  await c.audio([A, B], 6); // Start with two mics, both talking
  c.json({ type: 'flush' }); // Stop while both are mid-sentence
  await sleep(2500);
  const ids = c.finals().map((m) => m.id);
  t.check('PROT-MIC-01', 'switching between one and two mics mid-recording keeps transcribing', before >= 2 && c.finals().length > before, `${before} then ${c.finals().length} sentences`);
  // The mics share one id sequence, given out as speech starts, frame by frame across the mics: a sentence that began
  // after another had ended has the higher id, also across the layout changes. Not the order the finals arrive in: a
  // line that cannot be a copy is published at once (#47, UNIT-WAIT-01), so a later sentence on the other mic can
  // come first (B's first sentence in the second layout can: it starts with A's and is shorter). The page and the
  // .txt sort by web/order.ts.
  const finals = c.finals();
  const backwards = finals.flatMap((a) => finals.filter((b) => a.end <= b.start && a.id >= b.id).map((b) => `#${a.id} ${a.start}–${a.end} s before #${b.id} ${b.start}–${b.end} s`));
  t.check('PROT-MIC-02', 'sentence ids are unique and follow the order speech started: a sentence that began after another ended has the higher id, across mics and layouts',
    new Set(ids).size === ids.length && !backwards.length,
    `arrived ${ids.join(',')}; by start ${[...finals].sort((a, b) => a.start - b.start || a.id - b.id).map((m) => `#${m.id} mic${m.mic + 1} ${m.start}–${m.end} s`).join(', ')}${backwards.length ? `; going back: ${backwards.join('; ')}` : ''}`);
  const lastStart = Math.max(...c.finals().map((m) => m.start));
  const tailMics = new Set(c.finals().filter((m) => m.start > lastStart - 4).map((m) => m.mic));
  t.check('PROT-MIC-03', 'Stop while both mics are talking finishes both', tailMics.has(0) && tailMics.has(1), [...tailMics].map((m) => `mic${m + 1}`).join(' '));
  const audioFiles = c.msgs.filter((m) => m.type === 'file' && m.kind === 'audio').map((m) => path.basename(m.path));
  const wavSec = audioFiles.map((f) => (fs.statSync(path.join(server.transcripts, f)).size - 44) / (2 * SR));
  t.check('PROT-MIC-04', 'one WAV per mic, opened once (never overwritten) and as long as the audio sent',
    audioFiles.length === 2 && new Set(audioFiles).size === 2 && Math.abs(wavSec[0] - 30) < 0.2 && Math.abs(wavSec[1] - 14) < 0.2,
    audioFiles.map((f, i) => `${f}: ${wavSec[i].toFixed(1)} s`).join(', '));
  const txt = fs.readdirSync(server.transcripts).filter((f) => f.endsWith('.txt'));
  t.check('PROT-MIC-05', 'the transcript file has a line per sentence', txt.length === 1 && fs.readFileSync(path.join(server.transcripts, txt[0]), 'utf8').trim().split('\n').length === c.finals().length);
  c.json({ type: 'reset' }); // Clear
  await c.audio([A], 7);
  c.json({ type: 'flush' });
  await sleep(1500);
  t.check('PROT-MIC-06', 'Clear starts new transcript and audio files', fs.readdirSync(server.transcripts).filter((f) => f.endsWith('.txt')).length === 2);

  // ---------- broken input ----------
  c.ws.send(new Uint8Array([1, 2]).buffer); // too short
  c.ws.send(new Uint32Array([0, 0, 0]).buffer); // zero mics
  c.ws.send(new Float32Array(1 + 1601).buffer); // samples don't split evenly
  const five = new Float32Array(1 + 5 * 1600);
  new Uint32Array(five.buffer, 0, 1)[0] = 5; // more mics than allowed: the first MAX_MICS are used
  c.ws.send(five.buffer);
  c.ws.send('not json');
  const n = c.msgs.length;
  c.json({ type: 'tuning', values: {} });
  await sleep(400);
  t.check('PROT-ERR-01', 'broken frames and bad JSON neither crash the server nor close the connection', c.ws.readyState === WebSocket.OPEN && c.msgs.slice(n).some((m) => m.type === 'tuning')); // not a heartbeat
  await c.close();
  const mono = await connect(server, { mono: true });
  await mono.audio([A], 8);
  mono.json({ type: 'flush' });
  await sleep(1500);
  t.check('PROT-ERR-02', 'a plain mono client (no ?mics) still works', mono.finals().length >= 1 && mono.finals().every((m) => m.mic === 0));
  await mono.close();

  // ---------- startup and shutdown ----------
  const clash = spawn(process.execPath, [path.join(ROOT, 'server.ts')], { env: { ...process.env, PORT: String(server.port), SETTINGS_FILE: path.join(server.dir, 'clash.json'), PROFILES_FILE: path.join(server.dir, 'clash-profiles.json') } });
  let clashOut = '';
  clash.stderr.on('data', (d) => (clashOut += d));
  const clashCode = await new Promise((r) => clash.on('exit', r));
  t.check('PROT-RUN-01', 'a port in use gives a clear message and exit code 1', clashCode === 1 && clashOut.includes('already in use'));

  // ---------- the calibration's analysis with the room's local model (step 5 of the per-mic plan) ----------
  // The words are written out too: the take's voices are not the script's words (calibrationTake), so the WER is high
  // and some sentences are "far"; this checks the flow, not the accuracy. Then a meeting: the model still transcribes.
  const take = calibrationTake();
  const calStart = Date.now();
  const calRes = await fetch(`${server.url}/calibrate`, { method: 'POST', headers: { Origin: server.url, 'Content-Type': 'application/octet-stream', 'X-Marks': JSON.stringify(take.marks) }, body: take.samples });
  const calLines: any[] = calRes.ok ? (await calRes.text()).trim().split('\n').map((l) => JSON.parse(l)) : [];
  const calSec = (Date.now() - calStart) / 1000;
  const calFirst = calLines[0];
  const writing = calLines.filter((l) => l.type === 'progress' && l.stage === 'transcribe');
  const calSum = calLines.at(-1)?.summary;
  const afterCal = await connect(server);
  await afterCal.audio([A], 8);
  afterCal.json({ type: 'flush' });
  await sleep(1500);
  const heardAfter = afterCal.finals().length;
  await afterCal.close();
  t.check('PROT-CAL-07', 'POST /calibrate with the room\'s local model: the start names it (not a cloud one), the sentences written out count up to the total announced, and the summary has the words measured (a WER for both settings, the model, more than one setting written out) and no note that words were not measured; a meeting right after is transcribed as before',
    calRes.status === 200 && calFirst?.type === 'start' && typeof calFirst.model === 'string' && calFirst.model.length > 0 && calFirst.cloud === false
      && writing.length > 1 && writing.at(-1).done === writing[0].total && writing.every((l, i) => l.total === writing[0].total && (i === 0 || l.done >= writing[i - 1].done))
      && calLines.at(-1)?.type === 'result' && typeof calSum?.wer.room === 'number' && typeof calSum?.wer.pick === 'number' && typeof calSum?.model === 'string' && calSum.transcribed > 1
      && !calSum.findings.some((f: any) => f.code === 'cloud-model' || f.code === 'no-model') && heardAfter >= 1,
    `${calRes.status} in ${calSec.toFixed(1)} s; start ${JSON.stringify(calFirst)}; written out ${writing.at(-1)?.done}/${writing[0]?.total}; ${calSum?.verdict}, WER ${JSON.stringify(calSum?.wer)}, ${calSum?.transcribed} settings written out with ${calSum?.model}, far ${calSum?.far?.join(' ') || 'none'}, findings ${calSum?.findings?.map((f: any) => f.code).join(' ')}; then a meeting: ${heardAfter} sentences`);

  // A take with the mixed and English sentences (?mixed=1): the app has no language part, so only the read sentences go
  // to the model; the bar's total is said before the first line and is where it ends (before #98's review, the mixed
  // ones went too, past the total announced).
  const mixedTake = calibrationTake({ mixed: true });
  const mixRes = await fetch(`${server.url}/calibrate?mixed=1`, { method: 'POST', headers: { Origin: server.url, 'Content-Type': 'application/octet-stream', 'X-Marks': JSON.stringify(mixedTake.marks) }, body: mixedTake.samples });
  const mixLines: any[] = mixRes.ok ? (await mixRes.text()).trim().split('\n').map((l) => JSON.parse(l)) : [];
  const mixWriting = mixLines.filter((l) => l.type === 'progress' && l.stage === 'transcribe');
  const mixSum = mixLines.at(-1)?.summary;
  const mixedMarks = mixedTake.marks.filter((m) => /^[ME]\d/.test(m.id)).length;
  t.check('PROT-CAL-09', 'POST /calibrate?mixed=1 with the room\'s local model, a take with the 15 mixed and English sentences: the sentences written out count 1 by 1 up to the total announced before the first, which never changes (the mixed and English ones are not sent: no language part in the app), no language step; the summary counts the 20 read ones, a WER for both settings, no language report',
    mixRes.status === 200 && mixedMarks === 15 && mixWriting.length > 1 && mixWriting[0].done === 0 && mixWriting.every((l, i) => l.total === mixWriting[0].total && (i === 0 || l.done === mixWriting[i - 1].done + 1)) && mixWriting.at(-1).done === mixWriting[0].total
      && !mixLines.some((l) => l.type === 'progress' && l.stage === 'language') && mixLines.at(-1)?.type === 'result' && mixSum.read === 20 && typeof mixSum.wer.room === 'number' && typeof mixSum.wer.pick === 'number' && mixSum.language === null,
    `${mixRes.status}; ${mixedMarks} mixed and English marks; written out ${mixWriting.map((l) => l.done).join(',')} of ${[...new Set(mixWriting.map((l) => l.total))].join(' → ')}; ${mixLines.at(-1)?.type}: read ${mixSum?.read}, WER ${JSON.stringify(mixSum?.wer)}, language ${JSON.stringify(mixSum?.language)}`);
} finally {
  await server.stop();
}

// Ctrl+C mid-sentence: the sentence being spoken is still transcribed and saved. (Signals: macOS and Linux;
// on Windows the desktop app asks the server to stop by message instead.)
if (process.platform === 'win32') {
  t.skip('PROT-RUN-02', 'stopping the server (Ctrl+C) saves the sentence being spoken', 'no SIGINT on Windows');
} else {
  const s2 = await startServer();
  try {
    const c = await connect(s2);
    await c.audio([A], 4); // mid-sentence, no Stop
    await sleep(300);
    const files = () => (fs.existsSync(s2.transcripts) ? fs.readdirSync(s2.transcripts).filter((f) => f.endsWith('.txt')) : []);
    process.kill(s2.pid as number, 'SIGINT'); // a started server has a pid
    await waitFor(() => files().length && fs.readFileSync(path.join(s2.transcripts, files()[0]), 'utf8').length > 10, 10000);
    const text = files().length ? fs.readFileSync(path.join(s2.transcripts, files()[0]), 'utf8') : '';
    t.check('PROT-RUN-02', 'stopping the server (Ctrl+C) saves the sentence being spoken', text.length > 10, JSON.stringify(text.slice(0, 60)));
  } finally {
    await s2.stop();
  }
}

// Stopped mid-sentence with a slow model: the server takes a while to write the last sentence. It heard nothing meanwhile,
// yet left the page connected, so what people said in that time was lost (up to 8 s; UI-NET-01 failed on it on GitHub,
// 2026-12-23). Now the page is let go at once, keeps its audio, and connects again when a server is back.
if (process.platform === 'win32') t.skip('PROT-RUN-05', 'a server that is stopped lets its pages go at once', 'no SIGTERM on Windows');
else {
  const slow = await fakeElevenLabs({ answerMs: 2000 });
  const s = await startServer({ model: 'elevenlabs-scribe-v2', env: { ELEVENLABS_API_KEY: 'test-key', ELEVENLABS_BASE_URL: slow.url } });
  try {
    const c = await connect(s);
    await c.audio([A], 4); // mid-sentence
    await sleep(300);
    const t0 = Date.now();
    const since = () => Date.now() - t0;
    const closed = new Promise<number>((resolve) => c.ws.once('close', () => resolve(since())));
    process.kill(s.pid as number, 'SIGTERM');
    const letGo = await Promise.race([closed, sleep(9000).then(() => Infinity)]);
    const again = await connect(s).then(() => 'taken', () => 'refused'); // while the last sentence is still being written
    const stillUp = s.log().includes('Saving the last sentence') && !(await Promise.race([s.exited.then(() => true), sleep(0).then(() => false)]));
    await Promise.race([s.exited, sleep(9000)]);
    const ended = since();
    const text = fs.existsSync(s.transcripts) ? fs.readdirSync(s.transcripts).filter((f) => f.endsWith('.txt')).map((f) => fs.readFileSync(path.join(s.transcripts, f), 'utf8')).join('') : '';
    t.check('PROT-RUN-05', 'a server that is stopped lets its pages go at once, before it has written the last sentence (which takes 2 s here), takes no new connection meanwhile, and still saves that sentence',
      letGo < 500 && again === 'refused' && stillUp && ended >= 1500 && /propoziția/.test(text), `connection closed after ${letGo} ms, a new one ${again}, the server ended after ${ended} ms; saved ${JSON.stringify(text)}`);
  } finally {
    await s.stop();
    await slow.close();
  }
}

// Stopping while the model loads (#62): SIGTERM a few milliseconds into the load, as `docker compose down` during a first
// start or the desktop app quitting while a model loads. Before the fix a transcribe.cpp load deadlocked exit() (the
// server never left and was killed after 10 s), and a model process just started (whisper-server, the NeMo server) was
// left running after the server was gone. Signals: macOS and Linux.
if (process.platform === 'win32') {
  t.skip('PROT-RUN-03', 'SIGTERM while the model loads in the server: it still exits, cleanly', 'no SIGTERM on Windows');
  t.skip('PROT-RUN-04', 'SIGTERM while a model\'s process starts: the server exits and the process is gone', 'no SIGTERM on Windows');
} else {
  /**
   * Starts a server on `model`, sends SIGTERM once begun() says its load is under way, and reports how it ended: seen,
   * the server got the signal mid-load (its "Stopping while … loads" line); missed, it exited cleanly but the load had
   * already ended (the test was too slow, not the server).
   */
  const stopWhileLoading = async (model: string, begun: (s: TestServer) => Promise<boolean> | boolean, { withProcess = false } = {}) => {
    const s = await startServer({ model, until: 'listening' });
    try {
      const t0 = Date.now();
      while (!(await begun(s)) && Date.now() - t0 < 60000) await sleep(5);
      const loading = await begun(s);
      const children = withProcess ? await childProcesses(s.pid as number) : []; // a started server has a pid
      const t1 = Date.now();
      process.kill(s.pid as number, 'SIGTERM');
      const exit = await Promise.race([s.exited, sleep(10000).then(() => null)]);
      const exitMs = Date.now() - t1;
      const t2 = Date.now();
      while (children.some((c) => alive(c.pid)) && Date.now() - t2 < 5000) await sleep(50);
      const left = children.filter((c) => alive(c.pid));
      const log = s.log();
      const seen = /Stopping while .* loads…/.test(log);
      const readyAfter = seen && / ready\b.*\(\d+\.\d s\)/.test(log.slice(log.search(/Stopping while/)));
      const clean = exit?.code === 0;
      const how = `${loading ? 'sent during the load' : 'the load had not begun'}; ${seen ? 'the server saw it mid-load' : 'no "Stopping while … loads" line'}${readyAfter ? ', then said the model was ready' : ''}; ${exit ? `exit code ${exit.code}${exit.signal ? ` by ${exit.signal}` : ''} in ${exitMs} ms` : 'no exit in 10 s'}`;
      return { ok: loading && seen && !readyAfter && clean, missed: loading && !seen && clean, how, children, left, goneMs: Date.now() - t2 };
    } finally {
      await s.stop();
    }
  };
  // In the server's own process (transcribe.cpp): the signal as the native load begins (its debug line). Parakeet 110M
  // loads in ~50 ms, so a signal that lands after the load is tried again, at most 3 times.
  let inProcess;
  const tries: string[] = [];
  do {
    inProcess = await stopWhileLoading('parakeet-ro-110m', (s) => /\[transcribe\.cpp\] loading/.test(s.log()));
    tries.push(inProcess.how);
  } while (inProcess.missed && tries.length < 3);
  t.check('PROT-RUN-03', 'SIGTERM while the model loads in the server: it exits by itself with code 0, the model never ready', inProcess.ok,
    tries.length > 1 ? `${inProcess.how} (try ${tries.length}; before it: ${tries.slice(0, -1).join(' / ')})` : inProcess.how);
  // A model served by its own process, one model per such engine as in the full tier; skipped when not installed.
  const { MODELS, isInstalled, isAvailable } = await import('../lib/models.ts');
  for (const id of ['whisper-large-v3-turbo', 'jackrabbit-110m-ro']) {
    const title = `SIGTERM while ${id}'s process starts: the server exits and the process is gone`;
    const m = MODELS.find((x) => x.id === id);
    if (!m || !isAvailable(m) || !isInstalled(m)) {
      t.skip('PROT-RUN-04', title, 'not installed or not runnable here');
      continue;
    }
    const r = await stopWhileLoading(id, async (s) => (await childProcesses(s.pid as number)).length > 0, { withProcess: true });
    t.check('PROT-RUN-04', title, r.ok && r.children.length >= 1 && !r.left.length,
      `${r.children.map((c) => `${c.name} (${c.pid})`).join(', ') || 'no process'} started; ${r.how}; ${r.left.length ? `still running: ${r.left.map((c) => c.pid).join(', ')}` : `process gone within ${r.goneMs} ms`}`);
  }
}

// The disk fills up while Save audio is on (#1): no file may grow past 300 blocks (300 KB on macOS, 150 KB on Linux),
// so the WAV is full after 9.6 s of 40 s (4.8 s on Linux). The server must keep transcribing and saving the
// transcript, tell the page once, and keep the WAV playable.
if (process.platform === 'win32') {
  t.skip('PROT-ERR-03', 'a disk that fills up while saving audio: the server keeps transcribing', 'needs ulimit (macOS, Linux)');
} else {
  const s5 = await startServer({ maxFileBlocks: 300 });
  try {
    const c = await connect(s5);
    c.ws.on('error', () => {}); // without the fix the server dies mid-test
    c.json({ type: 'options', saveAudio: true });
    for (let i = 0; i < 5; i++) await c.audio([A], 8); // A's sentence every 8 s, 40 s in all
    c.json({ type: 'flush' });
    const settled = () => c.msgs.filter((m) => m.type === 'vad' && m.speaking).every((v) => c.msgs.some((m) => m.type === 'final' && m.id === v.id));
    await waitFor(() => c.ws.readyState !== WebSocket.OPEN || settled(), 30000);
    const up = c.ws.readyState === WebSocket.OPEN && (await fetch(s5.url).then((r) => r.ok, () => false));
    const wav = c.msgs.find((m) => m.type === 'file' && m.kind === 'audio');
    const bytes = wav ? fs.readFileSync(path.join(s5.transcripts, path.basename(wav.path))) : Buffer.alloc(44);
    const data = bytes.length - 44;
    const header = bytes.readUInt32LE(40);
    const filled = header / (2 * SR); // seconds of audio the WAV kept
    const after = c.finals().filter((m) => m.start > filled).length;
    const errors = c.msgs.filter((m) => m.type === 'error').map((m) => m.message);
    const txt = fs.existsSync(s5.transcripts) ? fs.readdirSync(s5.transcripts).filter((f) => f.endsWith('.txt')) : [];
    const lines = txt.length ? fs.readFileSync(path.join(s5.transcripts, txt[0]), 'utf8').trim().split('\n').length : 0;
    t.check('PROT-ERR-03', 'a disk that fills up while saving audio: the server keeps transcribing and saving the transcript, the page is told once, the WAV stays playable',
      up && after >= 2 && lines === c.finals().length && errors.length === 1 && errors[0].startsWith('Could not save audio') && filled >= 4 && header === data - (data % 2),
      `alive ${up}; WAV ${filled.toFixed(1)} s of 40 s, header ${header === data ? 'matches the file' : `${header} bytes, file ${data}`}; ${after} sentences after it filled, ${c.finals().length} in all, ${lines} in the .txt; errors: ${errors.join(' | ') || 'none'}`);
    await c.close();
  } finally {
    await s5.stop();
  }
}

// The disk fills up while the transcript is saved (#19): no file may grow past 1 block (1,024 bytes on macOS, 512 on
// Linux) and Save audio is off, so the .txt is full after 8 of A's ~116-byte lines on macOS (4 on Linux); A speaks
// 12 times. A line that does not fit must leave the .txt as it was, and the page is told once.
if (process.platform === 'win32') {
  t.skip('PROT-ERR-04', 'a disk that fills up while saving the transcript: whole lines only, one error', 'needs ulimit (macOS, Linux)');
} else {
  const s6 = await startServer({ maxFileBlocks: 1 });
  try {
    const c = await connect(s6);
    for (let i = 0; i < 12; i++) await c.audio([A], 8);
    c.json({ type: 'flush' });
    const settled = () => c.msgs.filter((m) => m.type === 'vad' && m.speaking).every((v) => c.msgs.some((m) => m.type === 'final' && m.id === v.id));
    await waitFor(() => c.ws.readyState !== WebSocket.OPEN || settled(), 30000);
    const up = c.ws.readyState === WebSocket.OPEN && (await fetch(s6.url).then((r) => r.ok, () => false));
    const file = c.msgs.find((m) => m.type === 'file' && m.kind === 'text');
    const text = file ? fs.readFileSync(path.join(s6.transcripts, path.basename(file.path)), 'utf8') : '';
    const lines = text.split(/(?<=\n)/).filter(Boolean);
    const page = c.finals().map((m) => `[${fmtTime(m.start)}] ${m.text}\n`);
    const whole = lines.findIndex((l, i) => l !== page[i]); // -1: every line in the file is the page's, whole
    const errors = c.msgs.filter((m) => m.type === 'error').map((m) => m.message);
    t.check('PROT-ERR-04', 'a disk that fills up while saving the transcript: the server keeps transcribing, the .txt keeps only whole lines, the page is told once',
      up && whole === -1 && lines.length >= 2 && page.length - lines.length >= 2 && errors.length === 1 && errors[0].startsWith('Could not save transcript'),
      `alive ${up}; ${page.length} sentences, ${lines.length} lines in the .txt (${Buffer.byteLength(text)} bytes)${whole === -1 ? ', all whole' : `, line ${whole + 1} is ${JSON.stringify(lines[whole].slice(-40))}`}; `
        + `errors: ${errors.length > 2 ? `${errors.length} × ${errors[0]}` : errors.join(' | ') || 'none'}`);
    await c.close();
  } finally {
    await s6.stop();
  }
}

// The model choice is remembered: a server restarted without MODEL loads the saved one.
const s3 = await startServer();
let savedSettings: string | null = null;
try {
  const c = await connect(s3);
  c.json({ type: 'select', id: 'orukeet' });
  await waitFor(() => c.last('status')?.model === 'orukeet' && c.last('status').state === 'ready', 60000);
  savedSettings = path.join(path.dirname(s3.dir), `${path.basename(s3.dir)}-saved.json`);
  fs.copyFileSync(s3.settingsFile, savedSettings);
  t.check('PROT-MODEL-01', 'choosing a model loads it and reports ready', c.last('status').model === 'orukeet' && c.last('status').state === 'ready', `${c.last('status').state} ${c.last('status').model}`);
  await c.close();
} finally {
  await s3.stop();
}
const s4 = await startServer({ model: null, env: { SETTINGS_FILE: savedSettings as string } }); // set above
try {
  const c = await connect(s4);
  await sleep(300);
  t.check('PROT-MODEL-02', 'after a restart the chosen model is used again', c.last('models').active === 'orukeet', c.last('models').active);
  await c.close();
} finally {
  await s4.stop();
  fs.rmSync(savedSettings as string, { force: true });
}

// ---------- the ElevenLabs cloud model, against the stand-in (never the real service, TESTING.md §2) ----------
const fake = await fakeElevenLabs();
const s5 = await startServer({ model: 'elevenlabs-scribe-v2', env: { ELEVENLABS_API_KEY: 'test-key', ELEVENLABS_BASE_URL: fake.url } });
try {
  const c = await connect(s5);
  await c.audio([A, null], 10);
  c.json({ type: 'flush' });
  await waitFor(() => c.finals().length && fake.connections.every((x) => !x.audio.length || x.committed), 10000);
  await sleep(300);
  const offered = c.last('models').models.find((m) => m.id === 'elevenlabs-scribe-v2');
  const sentences = fake.connections.filter((x) => x.audio.length);
  const partials = c.msgs.filter((m) => m.type === 'partial');
  const lines = fs.readdirSync(s5.transcripts).filter((f) => f.endsWith('.txt')).flatMap((f) => fs.readFileSync(path.join(s5.transcripts, f), 'utf8').split('\n').filter(Boolean));
  t.check('PROT-CLOUD-02', 'with a key: the cloud model is offered and marked cloud, every sentence is streamed to ElevenLabs once, its texts are the live and final lines and the transcript',
    c.last('status').state === 'ready' && offered?.cloud && offered.installed && sentences.length >= 1 && sentences.every((x) => x.commits === 1 && x.key === 'test-key')
      && c.finals().length === sentences.length && c.finals().every((f) => /^propoziția \d+$/.test(f.text) && f.model === 'elevenlabs-scribe-v2')
      && partials.length > 0 && partials.every((p) => /^ascult \d+$/.test(p.text)) && lines.length === sentences.length,
    `${c.last('status').state}; ${sentences.length} sentence connection(s), ${(sentences.reduce((n, x) => n + x.audio.length, 0) / SR).toFixed(1)} s of 10 s sent; finals ${c.finals().map((f) => f.text).join(' | ')}; ${partials.length} live texts; ${lines.length} transcript lines`);
  t.check('PROT-CLOUD-03', 'the API key never reaches the page', !JSON.stringify(c.msgs).includes('test-key'));
  await c.close();
} finally {
  await s5.stop();
  await fake.close();
}

// ---------- the room's model changed while a calibration is analysed (review of #98, finding 1) ----------
// The room's local model, with the ElevenLabs stand-in offered: switching the room to it mid-analysis stops the analysis
// before a sentence reaches it (or any other model); the stand-in hears nothing. Back on the local model, a new one runs.
{
  const fakeCal = await fakeElevenLabs();
  const sw = await startServer({ env: { ELEVENLABS_API_KEY: 'test-key', ELEVENLABS_BASE_URL: fakeCal.url } });
  try {
    const c = await connect(sw);
    await waitFor(() => c.last('status')?.state === 'ready', 60000);
    const local = c.last('models')?.active;
    const take = calibrationTake();
    // The analysis read as it streams; switched at its first sentence written out.
    const lines: any[] = [];
    let switchedAt: any = null;
    const ended = new Promise<number>((resolve, reject) => {
      const body = Buffer.from(take.samples.buffer, take.samples.byteOffset, take.samples.byteLength);
      const req = http.request(`${sw.url}/calibrate`, { method: 'POST', headers: { Origin: sw.url, 'Content-Type': 'application/octet-stream', 'X-Marks': JSON.stringify(take.marks), 'Content-Length': String(body.length) } }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          text += chunk;
          for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n')) {
            const msg = JSON.parse(text.slice(0, at));
            text = text.slice(at + 1);
            lines.push(msg);
            if (!switchedAt && msg.type === 'progress' && msg.stage === 'transcribe' && msg.done >= 1) {
              switchedAt = msg;
              c.json({ type: 'select', id: 'elevenlabs-scribe-v2' });
            }
          }
        });
        res.on('end', () => resolve(res.statusCode as number));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(body);
    });
    const status = await ended;
    await sleep(500);
    const heard = fakeCal.connections.reduce((n, x) => n + x.audio.length, 0);
    const last = lines.at(-1);
    const after = lines.slice(lines.indexOf(switchedAt) + 1).filter((l) => l.type === 'progress' && l.stage === 'transcribe');
    c.json({ type: 'select', id: local });
    await waitFor(() => c.last('status')?.model === local && c.last('status')?.state === 'ready', 60000);
    const next = await fetch(`${sw.url}/calibrate`, { method: 'POST', headers: { Origin: sw.url, 'Content-Type': 'application/octet-stream', 'X-Marks': JSON.stringify(take.marks) }, body: take.samples });
    const nextLines: any[] = next.ok ? (await next.text()).trim().split('\n').map((l) => JSON.parse(l)) : [];
    await c.close();
    t.check('PROT-CAL-10', 'the room\'s model switched to the cloud one while an analysis writes its sentences out with the local model: the analysis ends with one error line (model-changed: the model was changed, analyse again) and no result, at most two more sentences written out after the switch (those already with the local model when it came), the ElevenLabs stand-in hears nothing, the log says so; back on the local model, a new analysis runs to its result with it',
      status === 200 && Boolean(switchedAt) && last?.type === 'error' && last.code === 'model-changed' && /model was changed/.test(last.message) && !lines.some((l) => l.type === 'result') && after.length <= 2
        && heard === 0 && /model was changed/.test(sw.log()) && next.status === 200 && nextLines[0]?.type === 'start' && nextLines[0].cloud === false && typeof nextLines[0].model === 'string' && nextLines.at(-1)?.type === 'result',
      `${status}; switched at ${switchedAt ? `${switchedAt.done}/${switchedAt.total}` : 'never'}, then ${after.length} more written out, ended ${last?.type} ${last?.code ?? ''}: ${last?.message ?? ''}; the stand-in heard ${(heard / SR).toFixed(1)} s; back on ${local}: ${next.status}, ${nextLines[0]?.model} → ${nextLines.at(-1)?.type}`);
  } catch (err: any) {
    t.check('PROT-CAL-10', 'the model switched during an analysis', false, err.stack);
  } finally {
    await sw.stop();
    await fakeCal.close();
  }
}

// ---------- a model per mic, with the ElevenLabs stand-in as the room's model ----------
// The room's model is the cloud stand-in, so this runs on any computer; a model that is not downloaded here stands for a
// mic's model that cannot start. With a local model downloaded (the Mac), Mic 2 also runs on it next to the cloud.
const fakeMm = await fakeElevenLabs();
const mm = await startServer({ model: 'elevenlabs-scribe-v2', env: { ELEVENLABS_API_KEY: 'test-key', ELEVENLABS_BASE_URL: fakeMm.url } });
const mmRan = new Set<string>();
const mmCheck: typeof t.check = (id, ...rest) => (mmRan.add(id), t.check(id, ...rest));
const CLOUD = 'elevenlabs-scribe-v2';
try {
  const c = await connect(mm);
  await sleep(300);
  const max = c.last('mics')?.max;
  const start = c.last('micModels');
  mmCheck('PROT-MICMODEL-01', 'on connect: micModels, every mic slot on the room\'s model and ready, that one model loaded, no memory taken by the cloud model and no warning',
    start?.mics.length === max && start.mics.every((m: any) => m.model === CLOUD && m.state === 'ready') && start.loaded.join() === CLOUD
      && start.needMb === 0 && start.totalMb > 0 && start.warning === null,
    JSON.stringify(start));

  const models = c.last('models').models;
  const notHere = models.find((m: any) => !m.installed && !m.cloud);
  c.json({ type: 'createProfile', name: 'Alt model', model: notHere?.id, ref: 'm1' });
  c.json({ type: 'createProfile', name: 'Niciunul', model: 'no-such-model', ref: 'm2' });
  await sleep(300);
  const alt = c.last('micSettings').profiles.find((p: any) => p.name === 'Alt model');
  const unknown = c.msgs.find((m) => m.type === 'profileRefused' && m.ref === 'm2');
  c.json({ type: 'micMode', mode: 'perMic' });
  c.json({ type: 'assign', mic: 1, profile: alt?.id });
  await sleep(300);
  const missing = c.last('micModels');
  // Mic 1's person, then Mic 2's: Mic 1's model writes its line, Mic 2's cannot start, which says so and stops no one.
  const lead = new Float32Array(1.5 * SR);
  const gap = new Float32Array(2 * SR);
  const join = (parts: Float32Array[]) => {
    const out = new Float32Array(parts.reduce((n, x) => n + x.length, 0));
    parts.reduce((at, x) => (out.set(x, at), at + x.length), 0);
    return out;
  };
  const m1 = join([lead, A, gap, new Float32Array(B.length + SR)]);
  const m2 = join([lead, new Float32Array(A.length), gap, B, new Float32Array(SR)]);
  await c.audio([m1, m2], Math.floor(m1.length / SR));
  c.json({ type: 'flush' });
  await waitFor(() => c.finals().length && c.msgs.some((m) => m.type === 'error'), 10000);
  await sleep(500);
  const errors = c.msgs.filter((m) => m.type === 'error').map((m) => m.message);
  mmCheck('PROT-MICMODEL-02', 'a profile with a model that is not downloaded, on Mic 2: Mic 2 says its model is not downloaded and names it, Mic 1 stays on the room\'s model; Mic 1\'s person gets lines from the room\'s model and Mic 2\'s sentence an error, not a line; an unknown model is refused (model-unknown)',
    Boolean(notHere) && alt?.model === notHere.id && unknown?.code === 'model-unknown'
      && missing.mics[0].model === CLOUD && missing.mics[0].state === 'ready' && missing.mics[1].model === notHere.id && missing.mics[1].state === 'error'
      && /not downloaded/.test(missing.mics[1].message) && missing.loaded.join() === CLOUD
      && c.finals().length >= 1 && c.finals().every((f) => f.mic === 0 && f.model === CLOUD) && errors.some((e) => /not downloaded/.test(e)),
    `${notHere?.id}: ${JSON.stringify(missing?.mics.slice(0, 2))}; finals ${c.finals().map((f) => `mic${f.mic + 1} ${f.model}`).join(', ')}; errors ${errors.join(' | ')}`);

  c.json({ type: 'updateProfile', id: alt?.id, model: CLOUD });
  await sleep(300);
  const same = c.last('micModels');
  // A profile that was in use deleted: its mic goes back to the room's model.
  c.json({ type: 'createProfile', name: 'De șters', model: notHere?.id, ref: 'm3' });
  await sleep(300);
  const doomed = c.msgs.find((m) => m.type === 'profileDone' && m.ref === 'm3')?.id;
  c.json({ type: 'assign', mic: 0, profile: doomed });
  await sleep(300);
  const onIt = c.last('micModels').mics[0];
  c.json({ type: 'deleteProfile', id: doomed });
  await sleep(300);
  const afterDelete = c.last('micModels');
  c.json({ type: 'micMode', mode: 'shared' });
  await sleep(300);
  const shared = c.last('micModels');
  mmCheck('PROT-MICMODEL-03', 'Mic 2\'s profile changed to the room\'s own model: Mic 2 ready on it, still one model loaded (one copy for both mics); a profile with its own model on Mic 1, then deleted: Mic 1 back on the room\'s model; back to the same settings for all mics: every mic on the room\'s model',
    same.mics[1].model === CLOUD && same.mics[1].state === 'ready' && same.loaded.join() === CLOUD
      && onIt.model === notHere?.id && afterDelete.mics[0].model === CLOUD && afterDelete.mics[0].state === 'ready' && c.last('micSettings').assign[0] === null
      && shared.mics.every((m: any) => m.model === CLOUD && m.state === 'ready'),
    `${JSON.stringify(same.mics.slice(0, 2))}; loaded ${same.loaded}; Mic 1 on the profile: ${onIt.model}, after its delete: ${afterDelete.mics[0].model} ${afterDelete.mics[0].state}; shared: ${shared.mics.map((m: any) => m.model).join(', ')}`);

  // A local model next to the cloud, when one is downloaded here (TESTING.md §5: the Mac has them).
  const local = models.find((m: any) => m.installed && !m.cloud);
  if (!local) mmRan.add('PROT-MICMODEL-04'), t.skip('PROT-MICMODEL-04', 'a downloaded local model on Mic 2, next to the cloud model on Mic 1', 'no local model is downloaded on this computer');
  else {
    c.json({ type: 'updateProfile', id: alt?.id, model: local.id });
    c.json({ type: 'micMode', mode: 'perMic' });
    // On Mic 2's own model, not the last message before the change (Mic 2 ready on the cloud model).
    await waitFor(() => c.last('micModels')?.mics[1].model === local.id && c.last('micModels').mics[1].state !== 'loading', 180000);
    const both = c.last('micModels');
    const before = c.finals().length;
    await c.audio([m1, m2], Math.floor(m1.length / SR));
    c.json({ type: 'flush' });
    await waitFor(() => c.finals().slice(before).some((f) => f.mic === 1), 60000);
    await sleep(500);
    const lines = c.finals().slice(before);
    c.json({ type: 'micMode', mode: 'shared' });
    await waitFor(() => c.last('micModels')?.mics[1].model === CLOUD && c.last('micModels').loaded.length === 1, 30000);
    mmCheck('PROT-MICMODEL-04', 'a downloaded local model on Mic 2: it loads and is ready next to the cloud model (two loaded); Mic 1\'s lines come from the cloud model and Mic 2\'s from the local one; back to the same settings for all mics, the local model is let go of',
      both.mics[0].model === CLOUD && both.mics[1].model === local.id && both.loaded.join() === `${CLOUD},${local.id}`
        && lines.some((f) => f.mic === 0) && lines.filter((f) => f.mic === 0).every((f) => f.model === CLOUD)
        && lines.some((f) => f.mic === 1) && lines.filter((f) => f.mic === 1).every((f) => f.model === local.id) && c.last('micModels').loaded.join() === CLOUD,
      `${local.id}: ${both.mics[1].message}; loaded ${both.loaded}; lines ${lines.map((f) => `mic${f.mic + 1} ${f.model}`).join(', ')}; after: ${c.last('micModels').loaded}`);
  }
  await c.close();
} catch (err: any) {
  for (const id of ['PROT-MICMODEL-01', 'PROT-MICMODEL-02', 'PROT-MICMODEL-03', 'PROT-MICMODEL-04'].filter((id) => !mmRan.has(id))) t.check(id, 'the per-mic model checks ran', false, err.stack);
} finally {
  await mm.stop();
  await fakeMm.close();
}

// ---------- four mics, the most the app takes ----------
// The model is the ElevenLabs stand-in, so these run on a computer without a speech model: which mic a line is on is
// the server's own work (the frames, voice detection, the gate between mics, the copy check), whatever writes the
// words. SCN-10 and SCN-11 ask the same of the real model. Every sentence gets words of its own from the stand-in.
{
  const cloud = await fakeElevenLabs({ text: (c) => `rostirea${c.index} cuvântul${c.index} fraza${c.index}` });
  const cloudEnv = { ELEVENLABS_API_KEY: 'test-key', ELEVENLABS_BASE_URL: cloud.url };
  const four = await startServer({ model: 'elevenlabs-scribe-v2', env: cloudEnv }); // MAX_MICS unset: four
  const two = await startServer({ model: 'elevenlabs-scribe-v2', env: { ...cloudEnv, MAX_MICS: '2' } });
  const lineOf = (f: any) => ({ mic: f.mic as number, start: f.start as number, end: f.end as number, text: f.text as string });
  /** Play a room with Save audio on, Stop, and read what came back and what is on disk. */
  const record = async (server: TestServer, m: any, lines: number, { devices = false } = {}) => {
    const c = await connect(server);
    await sleep(200);
    c.json({ type: 'options', saveAudio: true });
    await c.room(m, { devices });
    c.json({ type: 'flush' });
    await waitFor(() => c.finals().length >= lines && cloud.connections.every((x) => !x.audio.length || x.committed), 15000);
    await sleep(600);
    const finals = c.finals();
    const max = c.last('mics')?.max;
    const micNumbers = [...new Set(c.msgs.filter((x) => 'mic' in x).map((x) => x.mic as number))].sort();
    const open = c.ws.readyState === WebSocket.OPEN;
    await c.close();
    const files = fs.readdirSync(server.transcripts).sort();
    const wavs = files.filter((f) => f.endsWith('.wav'));
    const wavSec = wavs.map((f) => (fs.statSync(path.join(server.transcripts, f)).size - 44) / (2 * SR));
    const txt = files.filter((f) => f.endsWith('.txt')).flatMap((f) => fs.readFileSync(path.join(server.transcripts, f), 'utf8').split('\n').filter(Boolean));
    const txtMics = txt.map((l) => l.match(/^\[\d\d:\d\d\] Mic (\d): \S/)?.[1] ?? '?').join('');
    fs.rmSync(server.transcripts, { recursive: true, force: true }); // the next recording's files alone
    return { finals, max, micNumbers, wavs, wavSec, txtMics, open, seats: seats(m, finals.map(lineOf)) };
  };
  const wavWords = (r: Awaited<ReturnType<typeof record>>) => r.wavs.map((f, i) => `${f.replace(/^.*?(-mic\d)?\.wav$/, '$1') || 'one mic'} ${r.wavSec[i].toFixed(1)} s`).join(', ');
  const ran = new Set<string>(); // which of the five got to their check, so a crash fails the others by name
  const check: typeof t.check = (id, ...rest) => (ran.add(id), t.check(id, ...rest));
  try {
    const m = fourMicRoom();
    let r = await record(four, m, FOUR_MIC_ROOM.lines);
    check('PROT-MIC-07', 'four mics in every frame, the default limit: four people in turn, then mics 3 and 4 at once, then mic 1: 7 lines, each with its speaker\'s mic (0…3), none twice; a WAV per mic (-mic1…-mic4) as long as the audio; the .txt names Mic 1…Mic 4',
      r.max === 4 && r.seats.ok && r.finals.length === FOUR_MIC_ROOM.lines && r.seats.perMic.join() === FOUR_MIC_ROOM.perMic.join()
        && r.wavs.length === 4 && r.wavs.every((f, i) => f.endsWith(`-mic${i + 1}.wav`)) && r.wavSec.every((x) => Math.abs(x - m.length) < 0.2) && /^1234(34|43)1$/.test(r.txtMics),
      `limit ${r.max}; ${r.seats.detail}; WAVs: ${wavWords(r)} (${m.length.toFixed(1)} s sent); .txt mics ${r.txtMics}`);

    // The fourth mic is taken out in the page after the first turn and chosen again before its person talks: frames of
    // three mics meanwhile, and no audio for 0.3 s each time the page reopens its capture.
    const away = fourMicRoom({ fourthAway: true });
    const awaySec = FOUR_MIC_ROOM.away[1] - FOUR_MIC_ROOM.away[0];
    r = await record(four, away, FOUR_MIC_ROOM.lines);
    check('PROT-MIC-08', 'the fourth of four mics taken out for 10 s between two turns and chosen again: the same 7 lines on the same mics; still one WAV per mic, mic 4\'s shorter by the time it was away',
      r.seats.ok && r.finals.length === FOUR_MIC_ROOM.lines && r.seats.perMic.join() === FOUR_MIC_ROOM.perMic.join() && r.wavs.length === 4
        && [0, 1, 2].every((i) => Math.abs(r.wavSec[i] - (away.length - 0.6)) < 0.2) && Math.abs(r.wavSec[3] - (away.length - awaySec - 0.3)) < 0.2,
      `${r.seats.detail}; WAVs: ${wavWords(r)} (${(away.length - 0.6).toFixed(1)} s sent, mic 4 ${(away.length - awaySec - 0.3).toFixed(1)} s)`);

    // The same, with the page saying which device each mic holds before every capture's audio (the `devices` message),
    // and lists that are none before each: a word, a device twice, fractions, an empty list, a negative number, nothing.
    r = await record(four, away, FOUR_MIC_ROOM.lines, { devices: true });
    check('PROT-MIC-11', 'the page says which device each mic holds, the fourth mic taken out and chosen again: the same 7 lines on the same mics and a WAV per mic; lists that are none (a word, a device twice, fractions, an empty list, a negative number, nothing), each sent before a good one, change nothing and the connection stays open',
      r.seats.ok && r.finals.length === FOUR_MIC_ROOM.lines && r.seats.perMic.join() === FOUR_MIC_ROOM.perMic.join() && r.wavs.length === 4 && r.open,
      `${r.seats.detail}; WAVs: ${wavWords(r)}; connection ${r.open ? 'open' : 'closed'}`);

    // A frame of five mics (a page that ignores the limit): the first four are used. A fifth person, alone on the fifth
    // mic, is not heard at all; then the person on mic 4 talks, in the same five-mic frames.
    const c = await connect(four);
    await sleep(200);
    c.json({ type: 'options', saveAudio: true });
    const quiet = new Float32Array(A.length + B.length + 4 * SR);
    const fifth = quiet.slice();
    fifth.set(A, 1.5 * SR);
    const fourth = quiet.slice();
    fourth.set(B, Math.round(1.5 * SR) + A.length + SR);
    await c.audio([null, null, null, fourth, fifth], quiet.length / SR);
    c.json({ type: 'flush' });
    await waitFor(() => c.finals().length >= 1 && cloud.connections.every((x) => !x.audio.length || x.committed), 15000);
    await sleep(600);
    const fiveMics = [...new Set(c.msgs.filter((x) => 'mic' in x).map((x) => x.mic as number))].sort();
    const fiveFinals = c.finals();
    const open = c.ws.readyState === WebSocket.OPEN;
    await c.close();
    const fiveWavs = fs.readdirSync(four.transcripts).filter((f) => f.endsWith('.wav')).sort();
    const bStart = 1.5 + A.length / SR + 1;
    check('PROT-MIC-09', 'frames of five mics: the first four are used: the person alone on a fifth mic gets no line and no message names a fifth mic; the person on mic 4 gets theirs; four WAVs; the connection stays open',
      open && fiveFinals.length >= 1 && fiveFinals.every((f) => f.mic === 3 && f.start > bStart - 0.5) && fiveMics.every((x) => x >= 0 && x <= 3)
        && fiveWavs.length === 4 && fiveWavs.every((f, i) => f.endsWith(`-mic${i + 1}.wav`)),
      `lines ${fiveFinals.map((f) => `mic${f.mic + 1} ${f.start.toFixed(1)}–${f.end.toFixed(1)} s`).join(' | ') || 'none'} (the fifth mic's person talks 1.5–${(1.5 + A.length / SR).toFixed(1)} s, mic 4's from ${bStart.toFixed(1)} s); `
        + `mics named in messages: ${fiveMics.map((x) => x + 1).join(', ') || 'none'}; ${fiveWavs.length} WAVs; connection ${open ? 'open' : 'closed'}`);

    // A room that allows two mics (MAX_MICS=2) and a page that sends four: the first two are used. The people on mics
    // 1 and 2 keep their lines; what the people on mics 3 and 4 say may be heard on either (their own mics are not
    // there), so those lines are not judged, only that none names a third or fourth mic.
    r = await record(two, m, 3);
    const own = r.finals.map(lineOf).filter((l) => m.utterances.some((u: any) => u.person < 2 && l.mic === u.person && Math.min(l.end, u.end + 0.5) - Math.max(l.start, u.start) > 0.5 * (u.end - u.start)));
    check('PROT-MIC-10', 'MAX_MICS=2 and a page that sends four mics: the limit is told as 2, only mics 1 and 2 are named in lines and messages, their people\'s three sentences are theirs, and two WAVs are written',
      r.max === 2 && r.finals.every((f) => f.mic === 0 || f.mic === 1) && r.micNumbers.every((x) => x === 0 || x === 1) && own.length >= 3
        && r.wavs.length === 2 && r.wavs.every((f, i) => f.endsWith(`-mic${i + 1}.wav`)) && r.wavSec.every((x) => Math.abs(x - m.length) < 0.2),
      `limit ${r.max}; lines ${r.finals.map((f) => `mic${f.mic + 1} ${f.start.toFixed(1)}–${f.end.toFixed(1)} s`).join(' | ')}; ${own.length} of the 3 sentences of mics 1 and 2 on their mic; WAVs: ${wavWords(r)}`);
  } catch (err: any) {
    for (const id of ['PROT-MIC-07', 'PROT-MIC-08', 'PROT-MIC-11', 'PROT-MIC-09', 'PROT-MIC-10'].filter((id) => !ran.has(id))) t.check(id, 'the four-mic checks ran', false, err.stack);
  } finally {
    await four.stop();
    await two.stop();
    await cloud.close();
  }
}

/** A server's child processes (its model's process): pid and name, from pgrep. */
async function childProcesses(pid: number): Promise<{ pid: number; name: string }[]> {
  const { stdout } = await promisify(execFile)('pgrep', ['-lP', String(pid)]).catch(() => ({ stdout: '' })); // exit 1: none
  return stdout.split('\n').filter(Boolean).map((line) => {
    const [p, ...name] = line.trim().split(/\s+/);
    return { pid: Number(p), name: name.join(' ') };
  });
}

/** Whether a process still exists (a zombie counts until it is reaped). */
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err.code === 'EPERM';
  }
}

async function waitFor(cond: () => unknown, ms: number = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (cond()) return true;
    await sleep(100);
  }
  return false;
}

t.finish();
