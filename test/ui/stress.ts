// The stress tier, in the page (TESTING.md §14): Chromium (Electron) with the fake mics of preload.cjs.
//   page: thousands of lines from a fake server: speed, memory, Copy/Download, reading back, projector, Clear
//   soak: a long meeting recorded in real time through the page, on the default model; its last part with the window hidden
//   net:  the server killed and restarted, and frozen, while the page records
//   dev:  a mic unplugged and plugged back while recording; the page reloaded mid-meeting; a second window on the page
//
//   npx electron test/ui/stress.ts --group page|soak|net|dev [--short] [--soak-minutes 120]   (ELECTRON_RUN_AS_NODE unset)
import { app, BrowserWindow, session } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../../lib/config.ts';
import { MODELS, isInstalled, isAvailable } from '../../lib/models.ts';
import { TUNING, tuningFrom } from '../../lib/tuning.ts';
import { ROOT, SR, coolDown, cooledWords, fakeServer, freePort, outOfPlace, saveWav, scratch, serverMemory, settledMemory, silence, sleep, startServer, suite, thermalPressure } from '../helpers.ts';
import { OPEN_FILES, OPEN_FILES_SLACK, freeze, openFiles, thaw } from '../system.ts';
import { SCRIPTS, Room, backlogCaught, contentWords, heatIn, heatWords, heavy, judge, loopOffset, loopTruth, loopTruthByWindow, meeting, memoryCheck, memoryWords, quantile, overlapAcross, serverMemoryOk, slowOverlapping, slowOverlappingMd, soakParts, table, voices, windowOffsets } from '../meeting.ts';

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const group = option('--group', 'page');
const short = args.includes('--short');
const MODEL = option('--model', process.env.TEST_MODEL ?? 'parakeet-ro-110m');
const OUT = process.env.STRESS_OUT ?? scratch('stress-out');
fs.mkdirSync(OUT, { recursive: true });
const SPEAKERS = scratch('stress-speakers');
const t = suite(`stress-${group}${short ? ' (short)' : ''}`);
const usable = (id) => {
  const m = MODELS.find((x) => x.id === id);
  return m && isInstalled(m) && isAvailable(m, { whisperBin: config.whisper.bin });
};
const p = (x, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : '—');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.on('window-all-closed', () => {}); // closing the test's windows must not quit before its servers are stopped

// ---------- the page ----------

const pageErrors: string[] = [];
function newWindow({ loop = false, width = 1100, height = 900, speakers = SPEAKERS } = {}) {
  const w = new BrowserWindow({
    width,
    height,
    show: false,
    webPreferences: {
      preload: path.join(ROOT, 'test', 'ui', 'preload.cjs'),
      contextIsolation: false,
      sandbox: false,
      backgroundThrottling: false, // a long run behaves like a window on screen
      additionalArguments: [`--ui-speakers=${speakers}`, ...(loop ? ['--ui-loop'] : [])],
    },
  });
  w.webContents.on('console-message', (e) => e.level === 'error' && pageErrors.push(e.message));
  return w;
}
const js = (w, code) => w.webContents.executeJavaScript(code);
const click = (w, id) => js(w, `document.getElementById('${id}').click()`);
const finalTexts = (w) => js(w, `[...document.querySelectorAll('#transcript .line:not(.partial) .text')].map((e) => e.textContent)`);
const status = (w) => js(w, `document.getElementById('status').dataset.state`);
/** What the page tells the person about the server: its state, the error banner (empty when hidden) and the status line. */
const told = (w) => js(w, `({ state: document.getElementById('status').dataset.state, error: document.getElementById('error').hidden ? '' : document.getElementById('error').textContent, text: document.getElementById('statusText').textContent })`);
/** The level label of each mic: "speech", "listening", "not connected", … */
const micStates = (w) => js(w, `[...document.querySelectorAll('#levels .level .speaking')].map((e) => e.textContent)`);
/**
 * Count, in the page, the seconds of audio (per mic) it hands to its WebSocket: the session's clock, which a reconnect
 * carries on (D2). DevTools reports a frame when the network takes it, so not while a frozen server reads nothing.
 */
const countSent = (w) => js(w, `(() => {
  window.__sentSec = 0;
  const send = WebSocket.prototype.send;
  WebSocket.prototype.send = function (d) {
    if (d instanceof ArrayBuffer) window.__sentSec += (d.byteLength - 4) / 4 / new Uint32Array(d, 0, 1)[0] / ${SR};
    return send.call(this, d);
  };
  return true;
})()`);
const sentSec = (w): Promise<number> => js(w, 'window.__sentSec');
const unplug = (w, id) => js(w, `(() => { const f = window.__fake; f.present = f.present.filter((x) => x !== '${id}'); const t = f.tracks['${id}']; if (t && t.readyState === 'live') { t.stop(); t.dispatchEvent(new Event('ended')); } navigator.mediaDevices.dispatchEvent(new Event('devicechange')); })()`);
const plug = (w, id) => js(w, `(() => { const f = window.__fake; if (!f.present.includes('${id}')) f.present.push('${id}'); navigator.mediaDevices.dispatchEvent(new Event('devicechange')); })()`);
const txtFiles = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.txt')).sort() : []);
const readLines = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
async function waitFor(fn, ms = 15000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await fn()) return true;
  return false;
}
/** Load the page fresh and pick the second fake mic (AirPods), so lines are labelled per mic. */
async function open(w, url) {
  await w.loadURL(url);
  await js(w, 'localStorage.clear(); sessionStorage.clear()');
  await w.loadURL(url);
  await waitFor(async () => (await status(w)) === 'ready' && (await js(w, `document.querySelectorAll('#mics select').length`)) >= 2);
  await js(w, `(() => { const s = document.querySelectorAll('#mics select')[1]; s.value = 'mic-b'; s.dispatchEvent(new Event('change')); })()`);
  await sleep(300);
}

/** Chrome's own counters (main-thread time, JS heap) and its WebSocket frames, through the DevTools protocol. */
async function devtools(w) {
  if (!w.webContents.getURL()) {
    // The protocol needs a page; it stays attached across loads. The fake mics can't load into a blank page: not an error.
    const errors = pageErrors.length;
    await w.loadURL('about:blank');
    pageErrors.length = errors;
  }
  const d = w.webContents.debugger;
  d.attach('1.3');
  await d.sendCommand('Performance.enable');
  await d.sendCommand('HeapProfiler.enable');
  return {
    metrics: async () => Object.fromEntries((await d.sendCommand('Performance.getMetrics')).metrics.map((m) => [m.name, m.value])),
    gc: () => d.sendCommand('HeapProfiler.collectGarbage'),
    /** Every WebSocket the page opened: frames sent (audio, wall time) and finals received (with wall time). */
    async sockets() {
      const conns = new Map(); // requestId -> { sent: [wall], finals: [], empty: [], opened }; failed retries never open
      let opened = 0;
      d.on('message', (e, method, params) => {
        if (method === 'Network.webSocketCreated') conns.set(params.requestId, { sent: [], finals: [], empty: [], opened: false });
        const c = conns.get(params.requestId);
        if (c && method === 'Network.webSocketHandshakeResponseReceived') Object.assign(c, { opened: true, index: opened++ });
        if (!c) return;
        if (method === 'Network.webSocketFrameSent' && params.response.opcode === 2) c.sent.push(Date.now());
        if (method === 'Network.webSocketFrameReceived' && params.response.opcode === 1) {
          const msg = JSON.parse(params.response.payloadData);
          if (msg.type === 'final' && msg.text) c.finals.push({ ...msg, mic: msg.mic ?? 0, arrival: Date.now() });
          // A sentence that got no text (a copy another mic heard more clearly, or nothing the model could read): a
          // line on another mic may have waited for it all the same (the soak's slowest lines, #103).
          else if (msg.type === 'final') c.empty.push({ ...msg, mic: msg.mic ?? 0, arrival: Date.now() });
        }
      });
      await d.sendCommand('Network.enable');
      return () => [...conns.values()].filter((c) => c.opened).sort((a, b) => a.index - b.index);
    },
  };
}
const processMb = (w) => {
  const pid = w.webContents.getOSProcessId();
  const m = app.getAppMetrics().find((x) => x.pid === pid);
  return m ? Math.round(m.memory.workingSetSize / 1024) : NaN;
};

/** The nodes of the page's transcript (itself and everything in it) and the lines it shows (#48). */
const transcriptDom = (w) => js(w, `(() => {
  const t = document.getElementById('transcript');
  const walk = document.createTreeWalker(t, NodeFilter.SHOW_ALL);
  let nodes = 1;
  while (walk.nextNode()) nodes++;
  return { transcript: nodes, lines: t.querySelectorAll('.line:not(.partial)').length };
})()`);

/** Fake mics that play the meeting `m` (a.wav, b.wav); the loop length in seconds. */
function speakFor(m) {
  const [m1, m2] = Room.render(m);
  saveWav(path.join(SPEAKERS, 'a.wav'), m1);
  saveWav(path.join(SPEAKERS, 'b.wav'), m2);
  saveWav(path.join(SPEAKERS, 'c.wav'), silence(1));
  return m1.length / SR;
}

// ---------- PAGE: a page holding hours of transcript ----------

/** n lines of a two-mic meeting from line `from` on, ~4.3 s each, a quarter overlapping the line before. */
function fakeLines(from, n) {
  const bank = fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'meeting-ro.txt'), 'utf8').split('\n').filter((l) => l && !l.startsWith('#') && contentWords(l) >= 3);
  const out: { id: number; mic: number; start: number; end: number; text: string }[] = [];
  let end = 0;
  for (let i = 0; i < from + n; i++) {
    const text = bank[(i * 7) % bank.length];
    const start = i % 4 === 3 ? end - 1 : end + 0.5 + (i % 3) * 0.4;
    end = start + 2.5 + (i % 5);
    if (i >= from) out.push({ id: i + 1, mic: i % 2, start, end, text });
  }
  return out;
}
const messages = (l) => {
  const w = l.text.split(' ');
  return [
    { type: 'vad', mic: l.mic, speaking: true, id: l.id },
    { type: 'partial', mic: l.mic, id: l.id, start: l.start, text: w.slice(0, Math.ceil(w.length / 3)).join(' ') },
    { type: 'partial', mic: l.mic, id: l.id, start: l.start, text: w.slice(0, Math.ceil((2 * w.length) / 3)).join(' ') },
    { type: 'final', mic: l.mic, id: l.id, start: l.start, end: l.end, text: l.text, model: 'fake', ms: 30 },
    { type: 'vad', mic: l.mic, speaking: false, id: l.id },
  ];
};

async function pageGroup() {
  const N = short ? 1000 : 5000;
  // Its speed is judged, so it starts on a Mac that is not hot from the group before it, and the checks that time the
  // page are known limits where macOS reported heavy thermal pressure while they ran (§14.5 #24).
  console.log(`page: ${cooledWords(await coolDown())}`);
  const heatLog: { at: number, level: number | null }[] = [];
  const readHeat = async () => heatLog.push({ at: Date.now(), level: await thermalPressure() });
  const heatTimer = setInterval(readHeat, 5000);
  heatTimer.unref();
  /** The worst thermal pressure from `t0` (Date.now()) until now, with a reading now. */
  const heatSince = async (t0: number) => (await readHeat(), heatIn(heatLog, t0, Infinity));
  for (const f of ['a', 'b', 'c']) saveWav(path.join(SPEAKERS, `${f}.wav`), silence(1));
  const fake = await fakeServer({ greet: [{ type: 'tuning', values: tuningFrom(config), defaults: tuningFrom(config), ranges: TUNING }] });
  const win = newWindow();
  try {
    await open(win, fake.url);
    await click(win, 'toggle'); // recording, as in a meeting (the fake mics are silent)
    const dt = await devtools(win);
    await js(win, `window.__long = []; new PerformanceObserver((l) => window.__long.push(...l.getEntries().map((e) => e.duration))).observe({ entryTypes: ['longtask'] }); true`);
    await dt.gc();
    const heap0 = (await dt.metrics()).JSHeapUsedSize;
    let shown = 0;
    const count = () => js(win, `document.querySelectorAll('#transcript .line:not(.partial)').length`);
    /** Send lines at `perSec` lines a second (Infinity: all at once) and wait until the page shows them. */
    const feed = async (list, perSec = 25) => {
      for (let i = 0; i < list.length; i++) {
        for (const msg of messages(list[i])) fake.send(msg);
        if (perSec !== Infinity) await sleep(1000 / perSec);
      }
      shown += list.length;
      return waitFor(async () => (await count()) >= shown, 120000);
    };

    // PAGE-01, 02: the lines of a long meeting, in batches of 500 to see whether each costs more as the page fills.
    const all = fakeLines(0, N);
    const fedFrom = Date.now();
    const batches: number[] = [];
    for (let b = 0; b < N; b += 500) {
      const before = await dt.metrics();
      await feed(all.slice(b, b + 500));
      const after = await dt.metrics();
      batches.push(((after.TaskDuration - before.TaskDuration) * 1000) / (Math.min(500, N - b) * 5));
    }
    const longest = Math.max(0, ...(await js(win, 'window.__long')));
    const heat1 = await heatSince(fedFrom);
    t.check('STRESS-PAGE-01', `${N} lines with their live guesses: each message costs no more at the end than at the start (≤ 2×), no task over 200 ms`,
      (batches.at(-1) as number) <= 2 * batches[0] && longest <= 200, `main-thread time per message: ${batches.map((x) => p(x, 2)).join(', ')} ms; longest task ${p(longest, 0)} ms${heatWords(heat1)}`, { known: heavy(heat1) });
    const dom = await js(win, `[...document.querySelectorAll('#transcript .line')].map((l) => ({ text: l.querySelector('.text').textContent, time: l.querySelector('time').textContent, overlap: l.classList.contains('overlap'), mic: l.dataset.mic, partial: l.classList.contains('partial') }))`);
    const expectOverlap = all.map((l) => all.some((o) => o.mic !== l.mic && Math.min(l.end, o.end) - Math.max(l.start, o.start) >= 0.5));
    const inOrder = dom.length === N && dom.every((d, i) => d.text === all[i].text && !d.partial && d.mic === String(all[i].mic + 1));
    const hourTimes = all.every((l, i) => l.start < 3600 || /^\d+:\d\d:\d\d$/.test(dom[i]?.time));
    const marks = dom.filter((d, i) => d.overlap !== expectOverlap[i]).length;
    t.check('STRESS-PAGE-02', `all ${N} lines shown in order, with hour times and ⇄ marks`, inOrder && hourTimes && marks === 0,
      `${dom.length} lines, in order ${inOrder}, last time ${dom.at(-1)?.time}, hour format ${hourTimes}, ${marks} wrong ⇄ marks`);

    // PAGE-03: Copy and Download.
    const ms = await js(win, `(() => { const t0 = performance.now(); document.getElementById('copy').click(); document.getElementById('download').click(); return performance.now() - t0; })()`);
    await sleep(800);
    const clip = (await js(win, 'window.__clipboard ?? ""')).split('\n');
    const down = (await js(win, 'window.__download ?? ""')).trim().split('\n');
    const hourLines = down.filter((l) => /^\[\d+:\d\d:\d\d\] /.test(l)).length;
    t.check('STRESS-PAGE-03', `Copy and Download with ${N} lines: within 1 s, every line, [h:mm:ss]`, ms <= 1000 && clip.length === N && down.length === N && hourLines === all.filter((l) => l.start >= 3600).length,
      `${p(ms, 0)} ms; Copy ${clip.length} lines, Download ${down.length} lines, ${hourLines} with hours`);

    // PAGE-04: someone reads back an hour while the meeting goes on.
    const scroll = () => js(win, `(() => { const t = document.getElementById('transcript'); return { top: t.scrollTop, height: t.scrollHeight, client: t.clientHeight }; })()`);
    await js(win, `(() => { const t = document.getElementById('transcript'); t.scrollTop = Math.round(t.scrollHeight / 2); })()`);
    const back = await scroll();
    await feed(fakeLines(N, 300));
    const stayed = await scroll();
    await js(win, `(() => { const t = document.getElementById('transcript'); t.scrollTop = t.scrollHeight; })()`);
    await feed(fakeLines(N + 300, 50));
    const follow = await scroll();
    const atBottom = follow.height - follow.top - follow.client < 80;
    t.check('STRESS-PAGE-04', 'reading back: the view stays put while 300 lines arrive; at the bottom it follows', back.height > back.client && Math.abs(stayed.top - back.top) <= 2 && atBottom,
      `scrolled to ${back.top} of ${back.height} px; after 300 lines ${stayed.top}; at the bottom after 50 more: ${atBottom}`);

    // PAGE-05: the projector view and a caption window keep up at line ~5,000.
    await click(win, 'projector');
    const captions = newWindow({ width: 1000, height: 600 });
    await captions.loadURL(`${fake.url}?display`);
    await sleep(800);
    const watch = `(() => { window.__seen = {}; new MutationObserver(() => { for (const el of document.querySelectorAll('.stage-line')) if (!(el.textContent in window.__seen)) window.__seen[el.textContent] = Date.now(); }).observe(document.getElementById('stage'), { subtree: true, childList: true, characterData: true }); return true; })()`;
    await js(win, watch);
    await js(captions, watch);
    const probes = fakeLines(N + 350, 5).map((l, i) => ({ ...l, text: `${l.text} (proba ${i + 1})` }));
    const probedFrom = Date.now();
    const sentAt: number[] = [];
    for (const l of probes) {
      sentAt.push(Date.now());
      for (const msg of messages(l)) fake.send(msg);
      await sleep(500);
    }
    shown += probes.length;
    await sleep(500);
    const lag = async (w) => {
      const seen = await js(w, 'window.__seen');
      return probes.map((l, i) => (Object.entries(seen as Record<string, number>).find(([text]) => text.includes(l.text))?.[1] ?? Infinity) - sentAt[i]);
    };
    const [onStage, onCaptions] = [await lag(win), await lag(captions)];
    const heat5 = await heatSince(probedFrom);
    t.check('STRESS-PAGE-05', `at line ~${N} the projector and the caption window show a new line within 300 ms`, [...onStage, ...onCaptions].every((x) => x <= 300),
      `projector ${onStage.map((x) => p(x, 0)).join(', ')} ms; caption window ${onCaptions.map((x) => p(x, 0)).join(', ')} ms${heatWords(heat5)}`, { known: heavy(heat5) });
    await js(win, `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);

    // PAGE-06: the server catching up after a backlog sends 500 lines at once.
    await js(win, 'window.__long = []');
    const burstFrom = Date.now();
    await readHeat();
    await feed(fakeLines(N + 355, 500), Infinity);
    const burst = Math.max(0, ...(await js(win, 'window.__long')));
    const t0 = Date.now();
    await js(win, `document.getElementById('openSettings').click(); document.getElementById('settingsClose').click(); 1`);
    const answer = Date.now() - t0;
    const heat6 = await heatSince(burstFrom);
    t.check('STRESS-PAGE-06', 'a burst of 500 lines: no task over 500 ms, a click answered within 200 ms after it', burst <= 500 && answer <= 200,
      `longest task ${p(burst, 0)} ms; click answered in ${answer} ms${heatWords(heat6)}`, { known: heavy(heat6) });

    // PAGE-07: Clear with the whole meeting on the page; its memory must come back.
    await dt.gc();
    const heapFull = (await dt.metrics()).JSHeapUsedSize;
    const clearMs = await js(win, `(() => { const t0 = performance.now(); document.getElementById('clear').click(); return performance.now() - t0; })()`);
    await sleep(500);
    await dt.gc();
    const heap1 = (await dt.metrics()).JSHeapUsedSize;
    const mb = (x) => p(x / 1048576, 1);
    t.check('STRESS-PAGE-07', `Clear with ${shown} lines: within 300 ms, page memory back within 20 MB of the start`, clearMs <= 300 && heap1 - heap0 <= 20 * 1048576,
      `Clear took ${p(clearMs, 0)} ms; JS heap ${mb(heap0)} MB at the start, ${mb(heapFull)} MB full, ${mb(heap1)} MB after Clear; page process ${processMb(win)} MB`);

    // PAGE-09: four mics, the most the app takes, in a window of its own whose fake mics hiss (so each has a level and
    // a state). Lines from all four at 25 a second, each mic's state flipping between speech and listening with them,
    // Mic 3 muted and unmuted on the way: every line carries its mic's label and colour, and Start, Projector,
    // Settings, every mic's tile, menu, meter and Mute button stay at the pixel they had before the first line.
    const hissing = scratch('ui-stress-four-mics');
    let seed = 7;
    const hiss = () => Float32Array.from({ length: 10 * SR }, () => ((seed = (seed * 16807) % 2147483647) / 2147483647 * 2 - 1) * 0.0017); // about -60 dBFS
    for (const f of ['a', 'b', 'c', 'd']) saveWav(path.join(hissing, `${f}.wav`), hiss());
    const four = newWindow({ loop: true, speakers: hissing });
    try {
      await open(four, fake.url); // Mic 2 chosen
      await js(four, `(() => { const f = window.__fake; f.devices.push({ deviceId: 'mic-d', label: 'Desk Microphone', groupId: 'g-d', audio: 'd' }); f.present.push('mic-d'); navigator.mediaDevices.dispatchEvent(new Event('devicechange')); })()`);
      await sleep(400);
      for (const [slot, id] of [[2, 'mic-c'], [3, 'mic-d']] as const) {
        await js(four, `(() => { const s = document.querySelectorAll('#mics select')[${slot}]; s.value = '${id}'; s.dispatchEvent(new Event('change')); })()`);
        await sleep(300);
      }
      await click(four, 'toggle');
      await sleep(1500);
      const controls = (): Promise<string> => js(four, `[...document.querySelectorAll('#toggle, #projector, #openSettings, #mics .mic-tile, #mics select, #levels .meter, #levels .mute')].map((el) => {
        const r = el.getBoundingClientRect();
        return [r.left, r.top, r.width, r.height].map(Math.round).join();
      }).join(' ')`);
      const mute3 = () => js(four, `document.querySelectorAll('#levels .mute')[2].click()`);
      const M = short ? 200 : 600;
      const lines4 = fakeLines(0, M).map((l, i) => ({ ...l, mic: i % 4 }));
      const before = await controls();
      const seenPlaces = new Set([before]);
      const states = new Set<string>();
      let sampling = true;
      const sampler = (async () => {
        while (sampling) {
          seenPlaces.add(await controls());
          for (const x of await micStates(four)) states.add(x);
          await sleep(150);
        }
      })();
      const shown4 = () => js(four, `document.querySelectorAll('#transcript .line:not(.partial)').length`);
      for (let i = 0; i < M; i++) {
        if (i === Math.floor(M / 3) || i === Math.floor((2 * M) / 3)) await mute3(); // muted for the middle third
        // The mic says "speech" while its sentence is on the way, as in a meeting: the line's end comes 40 ms later.
        const [speaking, guess1, guess2, final, quiet] = messages(lines4[i]);
        for (const msg of [speaking, guess1, guess2]) fake.send(msg);
        await sleep(40);
        for (const msg of [final, quiet]) fake.send(msg);
      }
      const all4 = await waitFor(async () => (await shown4()) >= M, 60000);
      sampling = false;
      await sampler;
      const after = await controls();
      const dom4 = await js(four, `[...document.querySelectorAll('#transcript .line:not(.partial)')].map((l) => ({ mic: l.dataset.mic, who: l.querySelector('.who').textContent, colour: getComputedStyle(l.querySelector('.who')).color }))`);
      const tiles4 = await js(four, `[...document.querySelectorAll('#mics .mic-tile')].map((x) => getComputedStyle(x).backgroundColor)`);
      const mislabelled = dom4.filter((d, i) => d.mic !== String(lines4[i]?.mic + 1) || d.who.trim() !== `Mic ${lines4[i]?.mic + 1}` || d.colour !== tiles4[lines4[i]?.mic]).length;
      t.check('STRESS-PAGE-09', `four mics, ${M} lines at 25 a second with every mic's state changing and Mic 3 muted on the way: each line has its mic's label and colour; Start, Projector, Settings, the mics' tiles, menus, meters and Mute buttons never move`,
        all4 && dom4.length === M && mislabelled === 0 && new Set(tiles4).size === 4 && seenPlaces.size === 1 && after === before && before.split(' ').length === 3 + 4 * 4
          && ['speech', 'listening', 'muted'].every((x) => states.has(x)),
        `${dom4.length} of ${M} lines shown, ${mislabelled} with another mic's label or colour; ${before.split(' ').length} controls watched, ${seenPlaces.size} set(s) of places seen${seenPlaces.size > 1 || after !== before ? ` (before ${before}; after ${after})` : ''}; `
        + `mic states seen: ${[...states].join(', ')}`);
    } finally {
      four.destroy();
    }
    t.check('STRESS-PAGE-08', 'no errors in the page console during the whole run', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
    captions.destroy();
  } finally {
    clearInterval(heatTimer);
    win.destroy();
    await fake.close();
  }
}

// ---------- SOAK: a long meeting in real time through the page ----------

async function soak() {
  const minutes = Number(option('--soak-minutes', 120));
  const model = usable(config.defaultModel) ? config.defaultModel : MODEL;
  const v = await voices({ people: 3 });
  const m = meeting(v, { minutes: SCRIPTS.soak });
  const period = speakFor(m);
  const server = await startServer({ model, timeoutMs: 900000 });
  const win = newWindow({ loop: true });
  const captions = newWindow({ width: 1000, height: 600 });
  try {
    const dt = await devtools(win);
    const sockets = await dt.sockets();
    console.log(`soak: ${model} ready on port ${server.port}`);
    await open(win, server.url);
    await js(win, `(() => { const c = document.getElementById('saveAudio'); c.checked = true; c.dispatchEvent(new Event('change')); })()`);
    await captions.loadURL(`${server.url}/?display`);
    await click(win, 'toggle');
    const start = Date.now();
    const live = sockets().length - 1; // the page loads twice in open(): its first connection is gone
    console.log(`soak: recording (page ${await status(win)})`);
    console.log(`soak: ${minutes} min in real time on ${model}, the page playing a ${p(period / 60, 0)}-minute meeting in a loop`);
    const samples: any[] = []; // { sec, page, heap, nodes, ...dom, server, serverParts }
    let banner = 0;
    // SOAK-09: its last part (a quarter, at most 30 minutes) with the window hidden, as a tab behind another or a
    // browser behind the video call: Chromium throttles a hidden page's timers, and the recording must not notice.
    const hideAt = (minutes - Math.min(30, minutes / 4)) * 60;
    const hidden: { from: number, to: number, states: string[], captions: string[], newest: boolean } = { from: NaN, to: NaN, states: [], captions: [], newest: false };
    const captionText = () => js(captions, `[...document.querySelectorAll('.stage-line')].map((e) => e.textContent).join('\\n')`);
    while (Date.now() - start < minutes * 60000) {
      await sleep(60000);
      const sec = (Date.now() - start) / 1000;
      if (sec >= hideAt && Number.isNaN(hidden.from)) {
        // A window that was never shown stays "visible" to the page (Electron), so it is shown, without the focus, then hidden.
        hidden.from = (sockets()[live]?.sent.length ?? 0) * 0.1;
        win.webContents.setBackgroundThrottling(true);
        win.showInactive();
        await sleep(500);
        win.hide();
        await sleep(2000);
        console.log(`soak: ${p(sec / 60, 0)} min: window hidden (the page says ${await js(win, 'document.visibilityState')})`);
      }
      if (!Number.isNaN(hidden.from)) {
        hidden.states.push(await js(win, 'document.visibilityState'));
        hidden.captions.push(await captionText());
      }
      const error = await js(win, `document.getElementById('error').hidden ? '' : document.getElementById('error').textContent`);
      if (error) banner++, console.log(`  ${p(sec / 60, 0)} min: error banner: ${error}`);
      const page = processMb(win);
      const metrics = await dt.metrics();
      const heap = metrics.JSHeapUsedSize / 1048576;
      // #48: the page's own memory (JS heap, DOM nodes: all of them, and the transcript's with its lines) and the
      // server's, with what it is made of.
      const dom = await transcriptDom(win);
      const srv = await serverMemory(server);
      samples.push({ sec, page, heap, nodes: metrics.Nodes, ...dom, server: srv.mb, serverParts: srv });
      if (Math.round(sec / 60) % 10 === 0) console.log(`  ${p(sec / 60, 0)} min: page ${page} MB (heap ${p(heap, 0)} MB, ${metrics.Nodes} DOM nodes, ${dom.transcript} in the transcript), server ${srv.mb} MB, ${sockets()[live]?.finals.length ?? 0} lines`);
    }
    // SOAK-09: while hidden the caption window still gets the newest line; shown again, the page holds every line.
    let shownAgain = { lines: NaN, finals: NaN };
    if (!Number.isNaN(hidden.from)) {
      const newestHidden = sockets()[live]?.finals.at(-1)?.text ?? '\u0000';
      hidden.newest = await waitFor(async () => (await captionText()).includes(newestHidden), 3000);
      hidden.to = (sockets()[live]?.sent.length ?? 0) * 0.1;
      win.showInactive();
      win.webContents.setBackgroundThrottling(false);
      await sleep(3000);
      shownAgain = { lines: (await transcriptDom(win)).lines, finals: sockets()[live]?.finals.length ?? 0 };
      win.hide(); // without throttling the page stays "visible" (Electron)
    }
    // SOAK-05: the caption window shows what the page shows.
    const newest = (await finalTexts(win)).at(-1);
    const onCaptions = await waitFor(async () => (await captionText()).includes(newest), 1000);
    // SOAK-08: where the model runs after the hours, as the page says it (#39): still the GPU, never moved to the CPU.
    const where = await js(win, `({ text: document.getElementById('statusText').textContent, title: document.getElementById('status').title })`);
    // SOAK-10: the Stop button's clock after the hours, its hidden part included (a hidden page's timers are slowed).
    const clock = await js(win, `document.getElementById('toggle').dataset.clock ?? ''`);
    const clockAt = (Date.now() - start) / 1000;
    await click(win, 'toggle');
    const stop = Date.now();
    await sleep(8000);
    await click(win, 'download');
    await sleep(800);
    const download = (await js(win, 'window.__download ?? ""')).trim().split('\n');
    const conn = sockets()[live];
    const lines = conn.finals.map((f) => ({ mic: f.mic, start: f.start, end: f.end, text: f.text, ms: f.ms, arrival: f.arrival }));
    const length = conn.sent.length * 0.1;
    const offsets = [0, 1].map((mic) => loopOffset(m, lines, mic, period));
    // The alignment is taken every 10 minutes (§14.5 #24): the page can lose audio under load (~1 s in the first hour
    // on 2026-11-11), and one alignment for the whole soak then puts the short replies of the passes before it on the
    // other mic. Lost audio is STRESS-SOAK-01's to judge; the detail of SOAK-02 says how far the alignment moved.
    const perWindow = windowOffsets(m, lines, offsets, length, period);
    const truthItems = loopTruthByWindow(m, offsets.map((o) => o ?? 0), perWindow, length, period);
    const alignMoved = (mic: number) => {
      const xs = perWindow.map((w) => w.offsets[mic]).filter((x): x is number => x !== null);
      return xs.length ? Math.max(...xs) - Math.min(...xs) : NaN;
    };
    // The delay people see: from when the audio at a line's end was sent, to when the line arrived.
    const delayOf = (l: { end: number, arrival: number }) => (l.arrival - conn.sent[Math.min(conn.sent.length - 1, Math.max(0, Math.ceil(l.end * 10) - 1))]) / 1000;
    const seen = lines.map((l) => ({ ...l, sentSec: undefined, delay: delayOf(l) }));
    const empty = conn.empty.map((f) => ({ mic: f.mic, start: f.start, end: f.end, text: '', ms: f.ms, arrival: f.arrival, delay: delayOf(f), empty: true }));
    // The 10-minute windows while the page was on screen (SOAK-02, 03), then the hidden part as one (SOAK-09).
    const wasHidden = !Number.isNaN(hidden.from) && hidden.states.length > 0 && hidden.states.every((x) => x === 'hidden');
    const j = judge(truthItems, seen, { groups: soakParts(length, wasHidden ? hidden : null) });
    // A line said over someone else's speech waits for the other mic's sentence (decision #6), so it is held to a
    // looser limit; solo lines, most of a meeting where people take turns, must come within 2 s.
    const inWindow = (g) => (l) => (l.start + l.end) / 2 >= g.start && (l.start + l.end) / 2 < g.end;
    const groups = j.groups as ((typeof j.groups)[number] & { delays?: number[], overlapDelays?: number[] })[]; // the two lists are added here
    for (const g of groups) {
      g.delays = j.lines.filter(inWindow(g)).filter((l) => l.solo).map((l) => l.delay);
      g.overlapDelays = j.lines.filter(inWindow(g)).filter((l) => !l.solo).map((l) => l.delay);
    }
    const full = groups.filter((g) => g.name !== 'hidden' && Math.min(g.end, length) - g.start >= 120); // at least 2 minutes of meeting
    const hiddenGroup = groups.find((g) => g.name === 'hidden');
    const windowsOk = full.every((g) => (g.solo.n + g.overlapped.n ? (g.solo.caught + g.overlapped.caught) / (g.solo.n + g.overlapped.n) : 1) >= 0.95 && g.wrong === 0);
    const p95 = full.map((g) => quantile(g.delays, 0.95));
    const over = overlapAcross(full.map((g) => g.overlapDelays ?? [])); // one p95 over the soak on screen (#103)
    fs.writeFileSync(path.join(OUT, 'soak.md'), [`# Soak: ${minutes} min in real time through the page (${model})`, '', `Mic offsets in the loop: ${offsets.map((o) => p(o, 2)).join(', ')} s; every 10 minutes (mic 1): ${perWindow.map((w) => p(w.offsets[0], 2)).join(', ')} s.`, '',
      table(j.groups, (g) => ({ 'Seen delay p95, solo (s)': p(quantile(g.delays, 0.95)), 'Overlapping (s)': p(quantile(g.overlapDelays, 0.95)), 'Page MB': samples.filter((s) => s.sec <= g.end).at(-1)?.page ?? '—', 'Server MB': samples.filter((s) => s.sec <= g.end).at(-1)?.server ?? '—' })), '',
      // As in meeting.md and mic3.md (test/stress.ts): what SOAK-02 counts as wrong, to trace it (issue #46).
      '## Lines that are wrong', '',
      ...j.lines.filter((l) => l.kind !== 'ok').slice(0, 50).map((l) => `- ${l.kind} · mic ${l.mic + 1} · ${p(l.start, 1)}–${p(l.end, 1)} s · ${l.text.slice(0, 90)}`),
      ...j.both.slice(0, 20).map(([a, b]) => `- both mics · ${p(a.start, 1)} s · mic ${a.mic + 1}: ${a.text.slice(0, 60)} · mic ${b.mic + 1}: ${b.text.slice(0, 60)}`), '',
      // What SOAK-03 counts for lines over other speech, to trace a slow one (#103): each waits for the other mic's
      // sentence (D5), so the line is listed with that mic's lines over it and what its people really said.
      '## Lines over other speech that set the p95', '',
      'In each part, the lines said over someone else\'s speech from the slowest down to the one that sets the part\'s p95 (at least 3). A line waits for the other mic\'s sentence over it (D5): '
        + 'under it, that mic\'s lines as the server cut them (also a sentence that got no text), how much later each ended, when it arrived and its own delay; then who really spoke there (the script). '
        + 'Times are seconds of the session; *in the meeting at* places the line in the looped meeting, so the same line can be found in another pass.', '',
      ...slowOverlappingMd(slowOverlapping(j.lines, [...j.lines, ...empty], truthItems, j.groups))].join('\n'));

    const wavs = fs.readdirSync(server.transcripts).filter((n) => n.endsWith('.wav')).map((n) => ({ n, sec: (fs.statSync(path.join(server.transcripts, n)).size - 44) / 2 / SR }));
    const recorded = (stop - start) / 1000;
    t.check('STRESS-SOAK-01', `${minutes} min through the page: no audio lost between page and server`, wavs.length === 2 && wavs.every((w) => Math.abs(w.sec - recorded) <= 2),
      `recorded ${p(recorded, 1)} s; ${wavs.map((w) => `${w.n.slice(-8)} ${p(w.sec, 1)} s`).join(', ')}`);
    t.check('STRESS-SOAK-02', 'lines keep coming: every 10 minutes ≥ 95 % of utterances caught, none on the wrong mic', windowsOk && offsets.every((o) => o !== null),
      `${full.map((g) => `${g.name}: ${g.solo.caught + g.overlapped.caught}/${g.solo.n + g.overlapped.n}, wrong ${g.wrong}`).join('; ')}; aligned every 10 minutes, moved ${p(alignMoved(0), 2)} s (mic 1), ${p(alignMoved(1), 2)} s (mic 2)`);
    t.check('STRESS-SOAK-03', 'the delay people see: solo lines p95 ≤ 2 s in every 10 minutes, the last no more than 0.5 s above the first; lines over other speech p95 ≤ 10 s over the whole soak on screen',
      p95.every((x) => x <= 2) && p95.at(-1) <= p95[0] + 0.5 && over.p95 <= 10,
      `solo p95 per 10 min: ${p95.map((x) => p(x, 1)).join(', ')} s; over other speech: p95 ${p(over.p95, 1)} s of ${over.n} lines, the slowest ${p(over.max, 1)} s (per 10 min: ${over.perWindow.map((x) => p(x, 1)).join(', ') || '—'} s)`);
    // Every sample, to trace a failure (#48), and every line the page got, judged, with its delay (#103).
    fs.writeFileSync(path.join(OUT, 'soak.json'), JSON.stringify({ samples, offsets, perWindow: perWindow.map((w) => ({ start: w.start, offsets: w.offsets })),
      lines: [...j.lines.map(({ mic, start, end, text, ms, arrival, delay, kind, solo }) => ({ mic, start, end, text, ms, arrival, delay, kind, solo })), ...empty] }));
    const warm = Math.min(1800, (minutes * 60) / 4);
    const series = (value) => samples.map((s) => ({ at: s.sec, value: value(s) }));
    // SOAK-04 (#48): judged on what the page's code controls. The process's own memory (its caches, fonts and drawing)
    // swings by 100 MB and more from minute to minute while the JS heap stays at a few MB, so it only has a ceiling:
    // its rise above the first minute (§14.5 #28). Not an absolute one: the test's two looping mics put their meeting
    // in the process (147 MB of samples) and macOS a baseline of its own, so on the Mac it starts at 466–473 MB, and a
    // ceiling of 500 MB, set when it ran at 177–384 MB, left some 30 MB, which the page's usual 0.4 MB a minute used up
    // in about an hour. Freshly written in the first minute, the test's audio is all in memory then; macOS may page some
    // of it out later, which only lowers what follows.
    const heap = memoryCheck(series((s) => s.heap), warm);
    const beyond = memoryCheck(series((s) => s.nodes - s.transcript), warm); // nodes that are not the transcript's
    const shown = samples.filter((s) => s.sec >= warm && s.lines > 0);
    const [perLine0, perLine1] = [shown[0], shown.at(-1)].map((s) => (s ? s.transcript / s.lines : NaN));
    const pageFirst = samples.find((s) => Number.isFinite(s.page))?.page ?? NaN;
    const pagePeak = Math.max(...samples.map((s) => s.page).filter(Number.isFinite));
    const micsMb = (2 * period * SR * 4) / 1048576; // each looping mic's meeting, one AudioBuffer (preload.cjs)
    t.check('STRESS-SOAK-04', 'page memory after warm-up: JS heap low point rises ≤ 10 MB; DOM nodes grow only with the lines shown; the page process ≤ 100 MB above its first minute',
      heap.growth <= 10 && beyond.growth <= 1000 && perLine1 <= 1.1 * perLine0 && pagePeak - pageFirst <= 100,
      `JS heap low point ${p(heap.from, 1)} → ${p(heap.to, 1)} MB; DOM nodes outside the transcript, low point ${p(beyond.from, 0)} → ${p(beyond.to, 0)}; `
      + `transcript nodes per line ${p(perLine0, 1)} (${shown[0]?.lines ?? '—'} lines) → ${p(perLine1, 1)} (${shown.at(-1)?.lines ?? '—'} lines); page process ${p(pageFirst, 0)} MB after the first minute (the test's two looping mics hold ${p(micsMb, 0)} MB of audio in it), peak ${p(pagePeak, 0)} MB (+${p(pagePeak - pageFirst, 0)}), end ${samples.at(-1)?.page ?? '—'} MB`);
    t.check('STRESS-SOAK-05', 'the caption window shows the newest line', onCaptions, JSON.stringify(newest?.slice(0, 60)));
    const srv = memoryCheck(series((s) => s.server), warm);
    const parts = (s) => (Number.isFinite(s?.serverParts?.heap) ? ` (heap ${s.serverParts.heap} with ${s.serverParts.used} in use, outside the heap ${s.serverParts.external}, native ${s.serverParts.native} MB)` : '');
    const end = samples.at(-1);
    t.check('STRESS-SOAK-06', 'server memory in real time, as STRESS-MEET-08: after warm-up its low point and median rise ≤ 50 MB and ≤ 10 MB per hour; its peak ≤ 400 MB above the first 30 min, and back down after it (last 10 min ≤ 50 MB above)',
      serverMemoryOk(srv),
      `${end?.serverParts?.footprint ? 'footprint' : 'resident'}: ${memoryWords(srv)}${parts(samples.find((s) => s.sec >= warm && s.server === srv.peak))}; end ${end?.server ?? '—'} MB${parts(end)}, resident ${end?.serverParts?.rss ?? '—'} MB`);
    const txt = fs.readdirSync(server.transcripts).filter((n) => n.endsWith('.txt')).flatMap((n) => fs.readFileSync(path.join(server.transcripts, n), 'utf8').split('\n').filter(Boolean));
    const lastIn = txt.some((l) => l.endsWith(lines.at(-1)?.text ?? '\u0000'));
    const differs = download.findIndex((l, i) => l !== txt[i]);
    const sorted = (x) => [...x].sort().join('\n');
    const same = sorted(download) === sorted(txt);
    const moved = outOfPlace(download, txt); // both in speaking order since #7 and #50
    t.check('STRESS-SOAK-07', 'after Stop: the last sentence is in the .txt, Download has the same lines in the same order, no error in the console or on the page',
      lastIn && same && moved === 0 && pageErrors.length === 0 && banner === 0,
      `last line saved ${lastIn}; Download ${download.length} lines, .txt ${txt.length}, same lines ${same}, ${moved} out of order${differs < 0 ? '' : ` (the first at line ${differs + 1}: ${JSON.stringify(download[differs]?.slice(0, 40))} vs ${JSON.stringify(txt[differs]?.slice(0, 40))})`}; `
      + `${pageErrors.length} console errors${pageErrors.length ? ` (${pageErrors.slice(0, 2).join(' | ').slice(0, 160)})` : ''}; error banner seen ${banner}×`);
    t.check('STRESS-SOAK-08', 'after the hours the page still says the model runs on the GPU (it never moved to the CPU)',
      /· ready on GPU$/.test(where.text) && /^Runs on GPU/.test(where.title) && !/could not/i.test(where.title), `status ${JSON.stringify(where.text)}, tooltip ${JSON.stringify(where.title)}`);
    if (hiddenGroup) {
      const g = hiddenGroup;
      const n = g.solo.n + g.overlapped.n;
      const caught = n ? (g.solo.caught + g.overlapped.caught) / n : 1;
      const soloP95 = quantile(g.delays ?? [], 0.95);
      const changed = new Set(hidden.captions).size;
      t.check('STRESS-SOAK-09', `the last ${p((hidden.to - hidden.from) / 60, 0)} min with the window hidden: ≥ 95 % caught, none on the wrong mic, solo p95 ≤ 2 s; the caption window keeps changing and has the newest line; shown again, the page holds every line`,
        caught >= 0.95 && g.wrong === 0 && soloP95 <= 2 && changed >= 2 && hidden.newest && Math.abs(shownAgain.lines - shownAgain.finals) <= 1,
        `hidden from ${p(hidden.from / 60, 1)} to ${p(hidden.to / 60, 1)} min (the page said ${[...new Set(hidden.states)].join(', ')}): caught ${g.solo.caught + g.overlapped.caught}/${n}, wrong ${g.wrong}, solo p95 ${p(soloP95, 1)} s; `
        + `the caption window showed ${changed} different texts in ${hidden.captions.length} minutes, the newest line ${hidden.newest ? 'there' : 'missing'}; shown again: ${shownAgain.lines} lines on the page, ${shownAgain.finals} received`);
    } else t.skip('STRESS-SOAK-09', 'the soak\'s last part with the window hidden', Number.isNaN(hidden.from) ? 'the soak was too short to hide its window' : `the window could not be hidden here: the page said ${[...new Set(hidden.states)].join(', ')} (a Mac with its screen locked did so on 2026-12-18: leave the screen unlocked)`);
    const clockSec = clock.split(':').reduce((sum: number, x: string) => sum * 60 + Number(x), 0);
    t.check('STRESS-SOAK-10', 'after the hours the Stop button\'s clock reads the time since Start, within 5 s (h:mm:ss past the first hour), the part with the window hidden included',
      /^(\d+:)?\d\d:\d\d$/.test(clock) && Math.abs(clockSec - clockAt) <= 5 && (clockAt < 3600 || /^\d+:\d\d:\d\d$/.test(clock)), `the clock read ${clock || 'nothing'} (${clockSec} s) ${p(clockAt, 0)} s after Start`);
  } finally {
    win.destroy();
    captions.destroy();
    await server.stop();
  }
}

// ---------- NET: the server dies and comes back, or freezes, while the page records ----------

async function net() {
  const v = await voices({ people: 3 });
  const m = meeting(v, { minutes: SCRIPTS.soak });
  const period = speakFor(m);
  const dir = scratch('net');
  const env = { PORT: String(await freePort()), TRANSCRIPTS_DIR: path.join(dir, 'transcripts'), SETTINGS_FILE: path.join(dir, 'settings.json'), PROFILES_FILE: path.join(dir, 'profiles.json') };
  // [minute, outage in seconds]; the last full-length one is longer than the page's 5-minute buffer (NET-02).
  const plan = short ? [[2, 5], [4, 30]] : [[10, 5], [25, 60], [40, 240], [58, 420]];
  // [minute, seconds frozen] (NET-03, D6): the server stops answering and keeps its connection open, as a server whose
  // computer sleeps, a process that hangs, or a network that holds the socket: SIGSTOP, then SIGCONT.
  const freezes = short ? [[5, 20]] : [[13, 20], [32, 120], [47, 360]];
  const end = short ? 7 : 72;
  // Each freeze lies where people talk, from its start to a minute after its thaw: the page plays the meeting in a loop
  // from Start, so a minute of the run is that minute of the loop, within a few seconds. Frozen in the break (the 20 s
  // at 17 min until #100), the frozen audio held no words and the first line after the thaw waited 2 min 43 s for the
  // next pass, while the check waits 60 s.
  const blockAt = (sec: number) => m.blocks.find((b) => b.start <= sec % period && sec % period < b.end)?.name ?? 'end of the loop';
  for (const [minute, sec] of freezes) {
    for (let s = minute * 60; s <= minute * 60 + sec + 60; s += 5) {
      if (['break', 'end of the loop'].includes(blockAt(s))) throw new Error(`the freeze at ${minute} min for ${sec} s reaches the meeting's ${blockAt(s)} at ${p(s / 60, 1)} min: move it where people talk`);
    }
  }
  const events = [...plan.map(([minute, sec]) => ({ minute, sec, frozen: false })), ...freezes.map(([minute, sec]) => ({ minute, sec, frozen: true }))].sort((a, b) => a.minute - b.minute);
  let server = await startServer({ model: MODEL, env });
  const servers = [server];
  let frozen: typeof server | null = null;
  const win = newWindow({ loop: true });
  try {
    const dt = await devtools(win);
    const sockets = await dt.sockets();
    await open(win, server.url);
    await js(win, `(() => { const c = document.getElementById('saveAudio'); c.checked = true; c.dispatchEvent(new Event('change')); })()`);
    await countSent(win);
    await click(win, 'toggle');
    const start = Date.now();
    const outages: any[] = []; // { minute, outage, shown, reconnect, conn, told }
    const stops: any[] = []; // the freezes: { minute, sec, shown, conn, from, held, to, dropped, told, toldText, firstLine, pageMb }
    for (const { minute, sec, frozen: stop } of events) {
      await sleep(start + minute * 60000 - Date.now());
      const shown = await finalTexts(win);
      if (stop) {
        const conn = sockets().length - 1;
        const base = await told(win);
        const from = await sentSec(win);
        const tFrom = Date.now();
        const pageMb = [processMb(win)];
        await freeze(server.pid as number);
        frozen = server;
        const t0 = Date.now();
        let noticed = Infinity;
        let words = '';
        while (Date.now() - t0 < sec * 1000) {
          await sleep(Math.min(1000, t0 + sec * 1000 - Date.now()));
          if (noticed !== Infinity) continue;
          const now = await told(win);
          if (now.state !== 'ready' || (now.error && now.error !== base.error)) [noticed, words] = [(Date.now() - t0) / 1000, `${now.error} ${now.text}`.trim()];
        }
        pageMb.push(processMb(win));
        // What the page had handed its socket by the thaw: all it recorded, or (D6) what it sent before it noticed the
        // freeze and kept the rest in its backlog, for the first message after the thaw.
        const held = await sentSec(win);
        const linesSince = () => sockets().slice(conn).reduce((sum, c) => sum + c.finals.length, 0); // a ping could reconnect
        const lines0 = linesSince();
        await thaw(server.pid as number);
        frozen = null;
        const t1 = Date.now();
        const came = await waitFor(async () => linesSince() > lines0, 60000);
        const firstLine = came ? (Date.now() - t1) / 1000 : Infinity;
        await sleep(30000);
        pageMb.push(processMb(win));
        // The session second of the thaw: all the page has sent by now, its backlog included, less what it recorded since.
        // Short of the wall clock by what the page dropped while frozen: a freeze longer than its 5-minute backlog keeps
        // the newest 5 minutes (D3), and the dropped audio is not in the session clock, which jumps at `held` (D6).
        const to = (await sentSec(win)) - (Date.now() - t1) / 1000;
        const dropped = (t1 - tFrom) / 1000 - (to - from);
        stops.push({ minute, sec, shown, conn, from, held, to, dropped, told: noticed, toldText: words, firstLine, pageMb, reconnected: sockets().length - 1 > conn });
        console.log(`net: frozen at ${minute} min (the meeting's ${blockAt(minute * 60)}) for ${sec} s; the page said so ${noticed === Infinity ? 'never' : `after ${p(noticed, 0)} s`}; a new line ${p(firstLine, 1)} s after the thaw`);
        continue;
      }
      const outage = sec;
      process.kill(server.pid as number, 'SIGKILL'); // a started server has a pid
      const before = sockets().length;
      await sleep(outage * 1000);
      server = await startServer({ model: MODEL, env });
      servers.push(server);
      const t0 = Date.now();
      const back = await waitFor(async () => (await status(win)) === 'ready' && sockets().length > before, 60000);
      await sleep(1000);
      const toldNow = await js(win, `document.getElementById('error').textContent + ' ' + document.getElementById('statusText').textContent`);
      outages.push({ minute, outage, shown, reconnect: back ? (Date.now() - t0) / 1000 : Infinity, conn: before, told: toldNow });
      console.log(`net: killed at ${minute} min for ${outage} s; page back after ${p(outages.at(-1).reconnect, 1)} s`);
    }
    await sleep(start + end * 60000 - Date.now());
    await click(win, 'toggle');
    await sleep(8000);
    const conns = sockets();
    // The lines each connection got and what happened when, next to the reports (the scratch folder goes): enough to
    // judge the run again. Times in ms since Start; a line's start and end in session seconds.
    const sinceStart = (wall: number | undefined) => (wall === undefined ? null : wall - start);
    fs.writeFileSync(path.join(OUT, 'net.json'), JSON.stringify({
      period,
      outages: outages.map((o) => ({ ...o, shown: o.shown.length })),
      freezes: stops.map((f) => ({ ...f, shown: f.shown.length })),
      connections: conns.map((c) => ({ chunks: c.sent.length, first: sinceStart(c.sent[0]), last: sinceStart(c.sent.at(-1)), finals: c.finals.map((x) => ({ mic: x.mic, start: x.start, end: x.end, text: x.text, arrival: sinceStart(x.arrival) })) })),
    }));
    const txt = fs.readdirSync(env.TRANSCRIPTS_DIR).filter((n) => n.endsWith('.txt')).sort().map((n) => fs.readFileSync(path.join(env.TRANSCRIPTS_DIR, n), 'utf8').split('\n').filter(Boolean));
    const saved = txt.flat();
    const lost = outages.flatMap((o) => o.shown.filter((text) => !saved.some((l) => l.endsWith(text))));
    // A reconnect carries the clock on (D2, #10): a connection's times start where the audio sent before it ended
    // (0.1 s a chunk). Counted from the connection's own start here, as the meeting's loop is matched per connection.
    const since = (k) => conns.slice(0, k).reduce((sum, c) => sum + c.sent.length * 0.1, 0);
    const own = (k) => (conns[k]?.finals ?? []).map((f) => ({ mic: f.mic, start: f.start - since(k), end: f.end - since(k), text: f.text }));
    // Where connection k's clock jumps, in its own seconds: a freeze on it that dropped audio (D6, past the page's
    // 5-minute backlog) goes on at `held` with audio that much later in the meeting. The 6-minute freeze at 47 min lies
    // on the connection opened after the kill at 40 min, so that kill's backlog is aligned on the lines before the jump
    // (aligned on all of them it caught 45/76 on 2026-12-22, `f4fce81`, and 76/76 so), and the 7-minute outage's drop on
    // the lines after it.
    const JUMP = 2; // s of audio short of the wall clock that count as dropped (the clocks part by less than 0.1 s in 6 min)
    const jumps = (k) => stops.filter((f) => f.conn === k && f.dropped > JUMP && f.held > f.from).map((f) => f.held - since(k));
    // The buffered audio: what the page recorded while the server was down is transcribed on the next connection.
    const buffered = (o) => {
      const c = conns[o.conn];
      const x = backlogCaught(m, own(o.conn), Math.min(o.outage, 300), period, Math.min(Infinity, ...jumps(o.conn)));
      return { ...x, burst: c.sent.filter((w) => w - c.sent[0] < 2000).length };
    };
    const regular = outages.filter((o) => o.outage <= 300);
    const b = regular.map(buffered);
    const caught = b.reduce((s, x) => s + x.caught, 0);
    const n = b.reduce((s, x) => s + x.n, 0);
    const wavs = fs.readdirSync(env.TRANSCRIPTS_DIR).filter((f) => f.endsWith('.wav')).map((f) => {
      const file = path.join(env.TRANSCRIPTS_DIR, f);
      const size = fs.statSync(file).size - 44;
      const said = fs.readFileSync(file).subarray(0, 44).readUInt32LE(40);
      return said <= size && size - said <= 2 * 3200;
    });
    // One transcript for the whole recording, its times never going back on a mic.
    const times = ((txt[0] ?? []).map((l) => l.match(/^\[([\d:]+)\] (?:(Mic \d+): )?/)).filter(Boolean) as RegExpMatchArray[])
      .map(([, at, mic]) => ({ mic, sec: at.split(':').reduce((sum, x) => sum * 60 + Number(x), 0) }));
    const latest: Record<number, number> = {};
    const backwards = times.filter(({ mic, sec }) => {
      const earlier = sec + 1 < (latest[mic] ?? -Infinity);
      latest[mic] = Math.max(latest[mic] ?? -Infinity, sec);
      return earlier;
    }).length;
    t.check('STRESS-NET-01', `(D2) the server killed ${regular.length}× while the page records: it reconnects, buffered audio transcribed, nothing shown is lost, one transcript with the clock going on`,
      regular.every((o) => o.reconnect <= 30) && !lost.length && (n ? caught / n : 1) >= 0.9 && wavs.every(Boolean) && txt.length === 1 && !backwards,
      `back after ${regular.map((o) => p(o.reconnect, 1)).join(', ')} s; ${lost.length} shown lines missing from the .txt; buffered audio caught ${caught}/${n}; ${wavs.filter(Boolean).length}/${wavs.length} WAVs playable; `
      + `${txt.length} transcript file(s), starting at ${txt.map((f) => f[0]?.slice(0, 7) ?? '—').join(', ')}, last line at ${txt[0]?.at(-1)?.slice(0, 9) ?? '—'}; ${backwards} line(s) earlier than one before it on the same mic`);
    const long = outages.find((o) => o.outage > 300);
    if (long) {
      const x = buffered(long);
      const before = conns[long.conn - 1];
      const prevLines = own(long.conn - 1).filter((l) => l.start >= Math.max(-Infinity, ...jumps(long.conn - 1)));
      const prevOffset = loopOffset(m, prevLines, 0, period);
      const dropAt = ((before.sent.length * 0.1 + prevOffset) % period + period) % period;
      const keptFrom = x.offsets[0] === null ? NaN : (((x.offsets[0] - dropAt) % period) + period) % period;
      const newest = Math.abs(keptFrom - (long.outage - 300)) < 20;
      const shownLoss = /lost|missing|pierd/i.test(long.told);
      t.check('STRESS-NET-02', `(D3) a ${long.outage / 60}-minute outage: the newest 5 minutes kept and the loss shown`, newest && shownLoss,
        `the page sent ${p((x.burst ?? 0) / 600, 1)} min of buffered audio, from ${p(keptFrom / 60, 1)} min after the drop (${newest ? 'the newest' : 'not the newest'} part); loss shown: ${shownLoss} (${JSON.stringify(long.told.trim().slice(0, 80))})`);
    } else t.skip('STRESS-NET-02', 'an outage longer than the page buffer', 'not in --short');

    // NET-03 (D6): nothing is lost and the server catches up. Each freeze is judged on its own stretch of the run, in
    // session seconds: the connection that froze, and any the page opened after it by itself, up to the next kill. Its
    // alignment never mixes two clocks: after the 7-minute outage (NET-02) the page keeps the newest 5 minutes, so the
    // session clock runs some 2 minutes behind the loop there, and aligned on every line to the end of the run the
    // 6-minute freeze lost about half its utterances to that clock (#100). The page tells the person while it lasts: the
    // server's heartbeat stops (D6), and not saying so within 15 s is a failure.
    // A page that drops audio while frozen (D6: past its 5-minute backlog) makes the clock jump at `held`; the freeze is
    // then judged in two parts, each aligned on the lines on its own side of the jump, and the dropped audio not at all.
    const wrapped = (d: number) => ((((d + period / 2) % period) + period) % period) - period / 2;
    const judgePart = (lines, start: number, end: number) => {
      const offsets = [0, 1].map((mic) => loopOffset(m, lines, mic, period));
      // The frozen audio's own lines aligned alone, against the whole: a clock that jumped while frozen shows here. Not
      // on fewer than 5 lines of a mic, where a sentence the meeting says twice can win the vote.
      const frozenLines = lines.filter((l) => l.start >= start && l.start < end);
      const shift = offsets.map((o, mic) => {
        if (frozenLines.filter((l) => l.mic === mic && contentWords(l.text) >= 4).length < 5) return null;
        const own = loopOffset(m, frozenLines, mic, period);
        return o === null || own === null ? null : wrapped(own - o);
      });
      const base = { lines: lines.length, offsets, shift };
      if (offsets.some((x) => x === null)) return { ...base, caught: 0, n: 1, wrong: 0 };
      const j = judge(loopTruth(m, offsets, end + 30, period), lines.filter((l) => l.start < end + 30), { groups: [{ name: 'frozen', start: start + 0.5, end: end - 0.5 }] });
      const g = j.groups[0];
      return { ...base, caught: g.solo.caught + g.overlapped.caught, n: g.solo.n + g.overlapped.n, wrong: g.wrong };
    };
    const judgeFreeze = (f) => {
      const next = outages.find((o) => o.minute > f.minute);
      const lines = conns.slice(f.conn, next ? next.conn : conns.length).flatMap((c) => c.finals).map((x) => ({ mic: x.mic, start: x.start, end: x.end, text: x.text }));
      const parts = f.dropped > JUMP && f.held > f.from && f.held < f.to
        ? [judgePart(lines.filter((l) => l.start < f.held), f.from, f.held), judgePart(lines.filter((l) => l.start >= f.held), f.held, f.to)]
        : [judgePart(lines, f.from, f.to)];
      return { parts, caught: parts.reduce((s, x) => s + x.caught, 0), n: parts.reduce((s, x) => s + x.n, 0), wrong: parts.reduce((s, x) => s + x.wrong, 0) };
    };
    const frozenLost = stops.flatMap((f) => f.shown.filter((text) => !saved.some((l) => l.endsWith(text))));
    const fj = stops.map(judgeFreeze);
    const [fc, fn] = [fj.reduce((s, x) => s + x.caught, 0), fj.reduce((s, x) => s + x.n, 0)];
    const caughtUp = stops.every((f) => f.firstLine <= 60) && !frozenLost.length && (fn ? fc / fn : 1) >= 0.9 && fj.every((x) => x.wrong === 0);
    const toldInTime = stops.every((f) => f.told <= 15);
    const signed = (x: number | null) => (x === null ? '—' : `${x < 0 ? '−' : '+'}${p(Math.abs(x), 2)}`);
    const aligned = (x) => `on its ${x.lines} lines: mics ${x.offsets.map((o) => p(o, 2)).join(' / ')} s, the frozen lines alone ${x.shift.map(signed).join(' / ')} s from that`;
    const freezeWords = (f, x) => `${f.sec} s at ${f.minute} min (${blockAt(f.minute * 60)}): caught ${x.caught}/${x.n}, ${x.wrong} wrong; `
      + `said so ${f.told === Infinity ? 'never' : `after ${p(f.told, 0)} s (${JSON.stringify(f.toldText.slice(0, 60))})`}, a new line ${p(f.firstLine, 1)} s after the thaw${f.reconnected ? ' on a new connection' : ''}; `
      + (x.parts.length === 1 ? `aligned ${aligned(x.parts[0])}`
        : `the page dropped ${p(f.dropped, 0)} s, so judged in two parts: the ${p(f.held - f.from, 0)} s it sent before it held the audio (${x.parts[0].caught}/${x.parts[0].n}) aligned ${aligned(x.parts[0])}, the ${p(f.to - f.held, 0)} s it kept (${x.parts[1].caught}/${x.parts[1].n}) aligned ${aligned(x.parts[1])}`)
      + `; page ${f.pageMb.join(' → ')} MB`;
    t.check('STRESS-NET-03', `(D6) the server frozen ${stops.length}× (it keeps the connection and answers nothing): the page says so within 15 s; after it, lines within 60 s, the frozen audio transcribed, nothing shown lost`,
      caughtUp && toldInTime,
      `${stops.map((f, k) => freezeWords(f, fj[k])).join('; ')}; `
      + `frozen audio caught ${fc}/${fn} in all, ${fj.reduce((s, x) => s + x.wrong, 0)} wrong; ${frozenLost.length} shown line(s) missing from the .txt`);
  } finally {
    if (frozen?.pid) await thaw(frozen.pid).catch(() => {}); // a frozen server cannot stop
    win.destroy();
    for (const s of servers) await s.stop().catch(() => {});
    // Every server's DEBUG log, one after another, next to the reports, as test/stress.ts keeps its groups' logs.
    fs.writeFileSync(path.join(OUT, 'net-server.log'), servers.map((s, i) => `===== server ${i + 1} of ${servers.length} =====\n${s.log()}`).join('\n'));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- DEV: a mic unplugged and plugged back, the page reloaded, a second window, while the page records ----------

/** The page's recording: Start, Saved audio on, the second fake mic (AirPods) on Mic 2. */
const recordingNow = (w) => js(w, `document.getElementById('toggleText').textContent === 'Stop'`);
const wavSeconds = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.wav')).sort() : []).map((n) => ({ n, sec: (fs.statSync(path.join(dir, n)).size - 44) / 2 / SR }));

async function dev() {
  const v = await voices({ people: 3 });
  const m = meeting(v, { minutes: SCRIPTS.soak });
  const period = speakFor(m);
  await unplugged(m, period);
  await reloads(m, period);
}

/**
 * DEV-01: Mic 2 (AirPods) unplugged 10 times during a 40-minute meeting (3 in 10 with --short), for 5 s to a minute,
 * as a Bluetooth headset that walks out of range, runs flat or is switched off: Mic 1 keeps its lines while Mic 2 is
 * gone, the person on Mic 2 is heard again as soon as it is back, one transcript, the WAVs as long as the recording.
 */
async function unplugged(m, period) {
  const minutes = short ? 10 : 40;
  const gone = short ? [10, 30, 5] : [5, 20, 60, 10, 45, 30, 15, 60, 8, 25];
  const server = await startServer({ model: MODEL });
  const win = newWindow({ loop: true });
  const errors = pageErrors.length;
  try {
    const dt = await devtools(win);
    const sockets = await dt.sockets();
    await open(win, server.url);
    await js(win, `(() => { const c = document.getElementById('saveAudio'); c.checked = true; c.dispatchEvent(new Event('change')); })()`);
    await countSent(win);
    await click(win, 'toggle');
    const start = Date.now();
    const live = sockets().length - 1;
    const outs: { from: number, to: number, sec: number, said: boolean, back: number }[] = []; // session seconds
    for (let k = 0; k < gone.length; k++) {
      await sleep(start + ((k + 1) * minutes * 60000) / (gone.length + 1) - Date.now());
      const from = await sentSec(win);
      await unplug(win, 'mic-b');
      const said = await waitFor(async () => (await micStates(win))[1] === 'not connected' && (await told(win)).error.includes('not connected'), 5000);
      await sleep(Math.max(0, gone[k] * 1000 - 100));
      await plug(win, 'mic-b');
      const to = await sentSec(win);
      const t0 = Date.now();
      const ok = await waitFor(async () => (await micStates(win))[1] !== 'not connected' && !(await told(win)).error, 10000);
      outs.push({ from, to, sec: gone[k], said, back: ok ? (Date.now() - t0) / 1000 : Infinity });
      console.log(`dev: Mic 2 unplugged for ${gone[k]} s at ${p((from) / 60, 1)} min; back after ${p(outs.at(-1)?.back, 1)} s`);
    }
    await sleep(start + minutes * 60000 - Date.now());
    await click(win, 'toggle');
    await sleep(8000);
    const conn = sockets()[live];
    const lines = conn.finals.map((f) => ({ mic: f.mic, start: f.start, end: f.end, text: f.text }));
    const length = conn.sent.length * 0.1;
    const offsets = [0, 1].map((mic) => loopOffset(m, lines, mic, period));
    const perWindow = windowOffsets(m, lines, offsets, length, period);
    // Mic 2's person while Mic 2 is gone (and as it comes back): Mic 1 may hear them, nobody owes their words.
    const truthItems = loopTruthByWindow(m, offsets.map((o) => o ?? 0), perWindow, length, period)
      .map((u) => ({ ...u, orphan: u.orphan || (u.home === 1 && outs.some((o) => u.at[1][1] > o.from - 0.5 && u.at[1][0] < o.to + 3)) }));
    const j = judge(truthItems, lines);
    const all = j.utterances.filter((u) => u.judged);
    const caught = all.length ? all.filter((u) => u.caught).length / all.length : 0;
    // Mic 1 while Mic 2 was gone (20 s or more): its person's lines kept coming.
    const mic1 = outs.filter((o) => o.to - o.from >= 20).map((o) => {
      const owed = all.filter((u) => u.home === 0 && u.at[0][0] >= o.from && u.at[0][1] <= o.to);
      return { o, owed: owed.length, caught: owed.filter((u) => u.caught).length };
    });
    // Mic 2's person, the first sentence after each return.
    const firstBack = outs.map((o, k) => all.filter((u) => u.home === 1 && u.at[1][0] >= o.to + 3 && u.at[1][0] < (outs[k + 1]?.from ?? Infinity)).sort((a, b) => a.at[1][0] - b.at[1][0])[0]).filter(Boolean);
    const txt = txtFiles(server.transcripts);
    const wavs = wavSeconds(server.transcripts);
    const newErrors = pageErrors.slice(errors);
    t.check('STRESS-DEV-01', `Mic 2 unplugged ${outs.length}× for 5 s to a minute while the page records: the page says so and lets it join again, Mic 1 keeps its lines, Mic 2's person heard as soon as it is back, ≥ 95 % caught, none on the wrong mic, one transcript, WAVs as long as the recording`,
      outs.every((o) => o.said && o.back <= 10) && mic1.every((x) => x.caught >= Math.ceil(0.9 * x.owed)) && firstBack.every((u) => u.caught) && caught >= 0.95 && j.all.wrong === 0
        && txt.length === 1 && wavs.length === 2 && wavs.every((w) => Math.abs(w.sec - length) <= 1) && newErrors.length === 0 && offsets.every((o) => o !== null),
      `said "not connected" ${outs.filter((o) => o.said).length}/${outs.length}, joined again after ${outs.map((o) => p(o.back, 1)).join(', ')} s; `
      + `Mic 1 while Mic 2 was gone: ${mic1.map((x) => `${x.caught}/${x.owed}`).join(', ') || '—'}; first sentence back on Mic 2 caught ${firstBack.filter((u) => u.caught).length}/${firstBack.length}; `
      + `caught ${all.filter((u) => u.caught).length}/${all.length}, wrong ${j.all.wrong}; ${txt.length} transcript(s); WAVs ${wavs.map((w) => p(w.sec, 1)).join(', ')} s for ${p(length, 1)} s sent; `
      + `${newErrors.length} console errors${newErrors.length ? ` (${newErrors.slice(0, 2).join(' | ').slice(0, 160)})` : ''}`);
  } finally {
    win.destroy();
    await server.stop();
  }
}

/**
 * TAB-01: the page reloaded 5 times in a 30-minute meeting (2 in 10 with --short), as a person who presses reload or
 * whose browser restores the tab, each time Start again: a transcript per part holding every line its Download had, and
 * the server back to its open files and memory. TAB-02: a second window on the page during the first part.
 */
async function reloads(m, period) {
  const minutes = short ? 10 : 30;
  const at = short ? [4, 7] : [7, 12, 17, 22, 27]; // minutes; the first part is longer, for the second window
  const second = short ? [1, 3] : [1, 5];
  const server = await startServer({ model: MODEL });
  const win = newWindow({ loop: true });
  let other: BrowserWindow | null = null;
  try {
    const dt = await devtools(win);
    const sockets = await dt.sockets();
    await open(win, server.url);
    await js(win, `(() => { const c = document.getElementById('saveAudio'); c.checked = true; c.dispatchEvent(new Event('change')); })()`);
    await sleep(2000);
    const files0 = await openFiles(server.pid);
    await click(win, 'toggle');
    const start = Date.now();
    const parts: { conn: number, download: string[] }[] = [{ conn: sockets().length - 1, download: [] }];
    const gaps: number[] = []; // open files between parts
    let mem0 = NaN;
    let tab: any = null;
    const download = async () => {
      await js(win, 'window.__download = null');
      await click(win, 'download');
      await sleep(800);
      return ((await js(win, 'window.__download ?? ""')) as string).trim().split('\n').filter(Boolean);
    };
    for (let k = 0; k <= at.length; k++) {
      if (k === 0) {
        // TAB-02: a second window on the page, opened and closed while the first records.
        await sleep(start + second[0] * 60000 - Date.now());
        const [files, mem] = [await openFiles(server.pid), await settledMemory(server.pid)];
        const from = Date.now();
        const w2 = newWindow();
        other = w2;
        await w2.loadURL(server.url);
        const ready = await waitFor(async () => (await status(w2)) === 'ready', 15000);
        await sleep(start + second[1] * 60000 - Date.now());
        const stillRecording = await recordingNow(win);
        const otherLines = (await js(w2, `document.querySelectorAll('#transcript .line').length`)) as number;
        await new Promise((resolve) => (w2.once('closed', () => resolve(null)), w2.close())); // close() lets the page say goodbye
        other = null;
        const to = Date.now();
        await sleep(10000);
        tab = { ready, stillRecording, otherLines, from, to, files: [files, await openFiles(server.pid)], mem: [mem, await settledMemory(server.pid)] };
      }
      await sleep(start + (at[k] ?? minutes) * 60000 - Date.now());
      parts[k].download = await download();
      if (k === at.length) break;
      await win.webContents.reload();
      await waitFor(async () => (await status(win)) === 'ready' && (await js(win, `document.querySelectorAll('#mics select')[1]?.value`)) === 'mic-b', 20000);
      await sleep(5000); // the server finishes the sentence it was hearing and closes the part's files
      gaps.push(await openFiles(server.pid));
      if (k === 0) mem0 = await settledMemory(server.pid);
      parts.push({ conn: sockets().length - 1, download: [] });
      await click(win, 'toggle');
    }
    await click(win, 'toggle');
    await sleep(8000);
    const [files1, mem1] = [await openFiles(server.pid), await settledMemory(server.pid)];
    const txt = txtFiles(server.transcripts).map((n) => readLines(path.join(server.transcripts, n)));
    const kept = parts.map((part, k) => ({ missing: part.download.filter((l) => !(txt[k] ?? []).includes(l)).length, extra: (txt[k] ?? []).filter((l) => !part.download.includes(l)).length, n: part.download.length }));
    const slack = OPEN_FILES_SLACK;
    t.check('STRESS-TAB-01', `the page reloaded ${at.length}× while it records, Start again each time: a transcript per part with every line of its Download, the server back to its open files and memory`,
      txt.length === parts.length && kept.every((x) => x.n > 0 && x.missing === 0 && x.extra <= 3) && Math.max(...gaps.slice(1), files1) <= gaps[0] + slack && mem1 - mem0 <= 30,
      `${txt.length} transcripts for ${parts.length} parts; per part: Download lines missing from its .txt ${kept.map((x) => `${x.missing}/${x.n}`).join(', ')}, .txt lines not in Download ${kept.map((x) => x.extra).join(', ')}; `
      + `${OPEN_FILES} ${files0} before the first Start, ${gaps.join(', ')} between parts (the first, after the model's first sentences, is the baseline), ${files1} at the end; memory ${mem0} → ${mem1} MB from the first reload to the end`);

    // TAB-02, judged on the first part's lines (its own session clock: the reload starts a new one).
    const c0 = sockets()[parts[0].conn];
    const lines = c0.finals.map((f) => ({ mic: f.mic, start: f.start, end: f.end, text: f.text }));
    const offsets = [0, 1].map((mic) => loopOffset(m, lines, mic, period));
    const sessionAt = (wall) => c0.sent.filter((w) => w < wall).length * 0.1;
    const span = tab ? { start: sessionAt(tab.from), end: sessionAt(tab.to) } : { start: 0, end: 0 };
    const j = offsets.every((o) => o !== null) ? judge(loopTruth(m, offsets, c0.sent.length * 0.1, period), lines, { groups: [{ name: 'second window', ...span }] }).groups[0] : null;
    const n = j ? j.solo.n + j.overlapped.n : 0;
    const got = j ? j.solo.caught + j.overlapped.caught : 0;
    t.check('STRESS-TAB-02', `a second window on the page for ${second[1] - second[0]} min while the first records: it connects, the recording goes on (≥ 90 % caught, none wrong), no extra transcript, the server back to its open files and memory after it closes`,
      !!tab && tab.ready && tab.stillRecording && !!j && (n ? got / n : 1) >= 0.9 && j.wrong === 0 && txt.length === parts.length && tab.files[1] <= tab.files[0] + slack && tab.mem[1] - tab.mem[0] <= 30,
      tab ? `second window ready ${tab.ready}, showing ${tab.otherLines} lines; first still recording ${tab.stillRecording}; caught ${got}/${n} while it was open, wrong ${j?.wrong ?? '—'}; `
        + `${OPEN_FILES} ${tab.files.join(' → ')}; memory ${tab.mem.join(' → ')} MB` : 'it never opened');
  } finally {
    other?.destroy();
    win.destroy();
    await server.stop();
  }
}

app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(true));
  session.defaultSession.setPermissionCheckHandler(() => true);
  session.defaultSession.setSpellCheckerLanguages([]); // Chromium would fetch a spelling dictionary from Google (as desktop/main.ts)
  try {
    await { page: pageGroup, soak, net, dev }[group]();
  } catch (err: any) {
    t.check(`STRESS-${group.toUpperCase()}-RUN`, `the ${group} group ran to the end`, false, err.stack);
  } finally {
    fs.rmSync(SPEAKERS, { recursive: true, force: true });
    t.finish();
    app.exit((process.exitCode ?? 0) as number); // a number here, or unset
  }
});
