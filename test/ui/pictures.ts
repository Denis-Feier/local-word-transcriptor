// Every screen of the page, in the four themes, against the last approved picture of it (test/ui/approved/): a change
// nobody meant is found by a program, and a person or an AI looks only at what changed (TESTING.md §8.1).
//
//   npm run test:pictures        compares; the changed ones are in test-results/<run>/pictures/index.html
//   npm run pictures:approve     makes the pictures of the last run the approved ones (approve-pictures.ts)
//
// The same page is drawn differently by each system's font renderer, so the approved pictures are Linux's, where
// GitHub tests every pull request; elsewhere the pictures are taken for the review but not compared. On Linux they are
// the same on every computer: one scale, the app's own fonts, one font for the few signs those lack (dejavu-fonts-ttf,
// through fonts.conf, which run-all.ts sets), and a page held still (preload-still.cjs).
import { app, BrowserWindow, nativeImage, session } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, speakers, saveWav, scratch, sleep, suite, fakeServer, fakeAnalysis, fakeSummary } from '../helpers.ts';
import { config } from '../../lib/config.ts';
import { tuningFrom, TUNING } from '../../lib/tuning.ts';

const THEMES = ['simple-dark', 'simple-light', 'sens-dark', 'sens-light'];
const APPROVED = path.join(ROOT, 'test', 'ui', 'approved');
const OUT = process.env.UI_OUT ?? scratch('pictures');
fs.mkdirSync(OUT, { recursive: true });
const COMPARE = process.platform === 'linux';
/** A pixel has changed when one of its colours differs by more than this (of 255); less is not visible. */
const SHADE = 3;

const VOICES = scratch('pictures-voices');
const { A, B } = speakers();
for (const [file, voice] of [['a.wav', A], ['b.wav', B], ['c.wav', A], ['d.wav', B]] as const) saveWav(path.join(VOICES, file), voice);
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.commandLine.appendSwitch('force-color-profile', 'srgb');
app.commandLine.appendSwitch('disable-lcd-text');
app.commandLine.appendSwitch('lang', 'en-US');
app.on('window-all-closed', () => {});
const t = suite('pictures');

/** A picture as Chromium drew it: four bytes a pixel. */
interface Picture { width: number; height: number; data: Buffer }
/** One part of a picture that changed, in pixels, and what the page has there. */
interface Change { x: number; y: number; width: number; height: number; pixels: number; what?: string }

const pictureOf = (image: Electron.NativeImage): Picture => ({ ...image.getSize(), data: image.toBitmap() });

/** The parts that differ: the changed pixels gathered in squares of 16, squares that touch being one part; biggest first. */
function changes(a: Picture, b: Picture): Change[] {
  const width = Math.max(a.width, b.width);
  const height = Math.max(a.height, b.height);
  if (a.width !== b.width || a.height !== b.height) return [{ x: 0, y: 0, width, height, pixels: width * height, what: `the size: ${a.width}×${a.height}, now ${b.width}×${b.height}` }];
  if (a.data.equals(b.data)) return [];
  const columns = Math.ceil(width / 16);
  const cells: Map<number, Change> = new Map();
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      if (Math.max(Math.abs(a.data[i] - b.data[i]), Math.abs(a.data[i + 1] - b.data[i + 1]), Math.abs(a.data[i + 2] - b.data[i + 2])) <= SHADE) continue;
      const cell = (y >> 4) * columns + (x >> 4);
      const c = cells.get(cell);
      if (c) {
        const [right, bottom] = [Math.max(c.x + c.width, x + 1), Math.max(c.y + c.height, y + 1)];
        c.x = Math.min(c.x, x);
        c.width = right - c.x;
        c.height = bottom - c.y;
        c.pixels++;
      } else cells.set(cell, { x, y, width: 1, height: 1, pixels: 1 });
    }
  }
  const parts: Change[] = [];
  while (cells.size) {
    const [first, start] = cells.entries().next().value as [number, Change];
    cells.delete(first);
    const part = { ...start };
    for (const queue = [first]; queue.length;) {
      const cell = queue.pop() as number;
      for (const dy of [-1, 0, 1]) {
        for (const dx of [-1, 0, 1]) {
          const column = (cell % columns) + dx;
          const next = cell + dy * columns + dx;
          const c = column >= 0 && column < columns ? cells.get(next) : undefined;
          if (!c) continue;
          cells.delete(next);
          queue.push(next);
          const [right, bottom] = [Math.max(part.x + part.width, c.x + c.width), Math.max(part.y + part.height, c.y + c.height)];
          part.x = Math.min(part.x, c.x);
          part.y = Math.min(part.y, c.y);
          part.width = right - part.x;
          part.height = bottom - part.y;
          part.pixels += c.pixels;
        }
      }
    }
    parts.push(part);
  }
  return parts.sort((p, q) => q.pixels - p.pixels);
}

/** The picture faded, with a frame in red around each part that changed. */
function marked(picture: Picture, parts: Change[]) {
  const data = Buffer.from(picture.data);
  for (let i = 0; i < data.length; i++) if (i % 4 !== 3) data[i] = 128 + ((data[i] - 128) >> 2);
  const red = (x: number, y: number) => {
    if (x >= 0 && y >= 0 && x < picture.width && y < picture.height) data.set([0, 0, 255, 255], (y * picture.width + x) * 4);
  };
  for (const p of parts) {
    for (let y = p.y; y < p.y + p.height && y < picture.height; y++) picture.data.copy(data, (y * picture.width + p.x) * 4, (y * picture.width + p.x) * 4, (y * picture.width + Math.min(p.x + p.width, picture.width)) * 4);
    for (const edge of [3, 4]) {
      for (let x = p.x - edge; x < p.x + p.width + edge; x++) [p.y - edge, p.y + p.height + edge - 1].forEach((y) => red(x, y));
      for (let y = p.y - edge; y < p.y + p.height + edge; y++) [p.x - edge, p.x + p.width + edge - 1].forEach((x) => red(x, y));
    }
  }
  return nativeImage.createFromBitmap(data, { width: picture.width, height: picture.height }).toPNG();
}

app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((wc, p, cb) => cb(true));
  session.defaultSession.setPermissionCheckHandler(() => true);
  session.defaultSession.setSpellCheckerLanguages([]); // Chromium would fetch a spelling dictionary from Google (as desktop/main.ts)
  const values = tuningFrom(config);
  const person = (id: string, name: string, over: object = {}) => ({
    id, name, tuning: values, model: null, created: '2026-12-20T10:03:00.000Z', updated: '2026-12-20T10:03:00.000Z', ...over,
  });
  const srv = await fakeServer({ greet: [{ type: 'tuning', values, defaults: values, ranges: TUNING }, {
    type: 'micSettings', mode: 'perMic', assign: ['ana', null, null, null], profiles: [
      person('ana', 'Ana', { calibration: { at: '2026-12-20T10:00:00.000Z', mic: 0, noiseDb: -61, speechAboveNoiseDb: 27, verdict: 'own', model: null } }),
      person('mihai', 'Mihai Ștefănescu'),
    ],
  }] as any[] });
  const win = new BrowserWindow({
    width: 1100, height: 800, useContentSize: true, show: false,
    webPreferences: { preload: path.join(ROOT, 'test', 'ui', 'preload-still.cjs'), contextIsolation: false, sandbox: false, additionalArguments: [`--ui-speakers=${VOICES}`] },
  });
  const errors: string[] = [];
  win.webContents.on('console-message', (e) => e.level === 'error' && errors.push(e.message));
  const js = <T = any>(code: string): Promise<T> => win.webContents.executeJavaScript(code);
  const until = async (code: string, what: string, ms = 10000) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(50)) if (await js(code)) return;
    throw new Error(`waited ${ms / 1000} s for ${what}`);
  };
  const open = async (query = '', prepare = '') => {
    await win.loadURL(srv.url + query);
    await js(`localStorage.clear(); sessionStorage.clear(); ${prepare}; true`);
    await win.loadURL(srv.url + query);
    await win.webContents.insertCSS(`
      *, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }
      .meter-fill { width: 46% !important; }
      #toggle[data-clock]::after { content: "12:34" !important; }`);
  };
  const ready = () => until(`document.getElementById('status').dataset.state === 'ready' && document.querySelectorAll('#mics select').length > 1`, 'the page');
  const click = (selector: string) => js(`document.querySelector(${JSON.stringify(selector)}).click(); true`);
  const pick = (slot: number, id: string) => js(`(() => { const s = document.querySelectorAll('#mics select')[${slot}]; s.value = '${id}'; s.dispatchEvent(new Event('change')); return true; })()`);

  /** The page as it is now: drawn anew, until two drawings in a row are the same. */
  const picture = async (): Promise<Picture> => {
    await js('document.fonts.ready.then(() => true)');
    let last: Picture | null = null;
    for (let i = 0; i < 20; i++) {
      win.webContents.invalidate();
      await sleep(60);
      const image = await win.webContents.capturePage().catch(() => null); // now and then fails with UnknownVizError (Chromium's compositor)
      if (!image || image.isEmpty()) continue;
      const now = pictureOf(image);
      if (last?.data.equals(now.data)) return now;
      last = now;
    }
    throw new Error('the page never stood still');
  };
  /** What the page has in the middle of a part that changed: "button#toggle". */
  const whatIsAt = async (c: Change) => js<string>(`(() => {
    const e = document.elementFromPoint(${c.x + c.width / 2}, ${c.y + c.height / 2});
    return e ? e.localName + (e.id ? '#' + e.id : e.classList.length ? '.' + [...e.classList].join('.') : '') : '';
  })()`);

  const taken: string[] = [];
  const report: { name: string; parts: Change[]; before: boolean }[] = [];
  /** The screen as it stands, in each theme: compared with its approved pictures. `fix` puts what still differs from run to run in place. */
  const screen = async (name: string, fix = '') => {
    await js(`window.__still = true; ${fix}; true`);
    for (const theme of THEMES) {
      await click(`[data-set-theme="${theme}"]`);
      const file = `${name}-${theme}`;
      const now = await picture();
      const png = nativeImage.createFromBitmap(now.data, { width: now.width, height: now.height }).toPNG();
      taken.push(file);
      fs.writeFileSync(path.join(OUT, `${file}.png`), png);
      if (!COMPARE) continue;
      const approved = path.join(APPROVED, `${file}.png`);
      const before = fs.existsSync(approved) ? pictureOf(nativeImage.createFromBuffer(fs.readFileSync(approved))) : null;
      const parts = before ? changes(before, now) : [];
      if (before && !parts.length) continue;
      for (const part of parts.slice(0, 5)) part.what ??= await whatIsAt(part);
      report.push({ name: file, parts, before: Boolean(before) });
      if (before) {
        fs.copyFileSync(approved, path.join(OUT, `${file}.approved.png`));
        fs.writeFileSync(path.join(OUT, `${file}.changed.png`), marked(now, parts));
      }
    }
    await js('window.__still = false; true');
  };

  try {
    // ---------- the main page ----------
    await open();
    await ready();
    await screen('start');
    await pick(1, 'mic-b');
    await click('#toggle');
    await until(`document.getElementById('toggleText').textContent === 'Stop'`, 'the recording');
    const say = (id: number, mic: number, text: string, start: number, over = {}) => srv.send({ type: 'final', id, mic, text, start, end: start + 3, model: 'fake', ms: 30, ...over });
    say(1, 0, 'Bună ziua, vă mulțumesc că ați venit. Începem cu bugetul pentru anul viitor.', 1);
    say(2, 1, 'Bună ziua. Am adus și cifrele din noiembrie.', 5);
    say(3, 0, 'Foarte bine, le trecem în raport.', 9);
    say(4, 1, 'Sigur, vi le trimit imediat.', 10);
    srv.send({ type: 'vad', mic: 0, speaking: true });
    srv.send({ type: 'partial', id: 5, mic: 0, text: 'atunci rămâne să stabilim', start: 14 });
    await until(`document.querySelectorAll('#transcript .line').length === 5`, 'the lines');
    await screen('meeting');
    await click('#projector');
    await until(`!document.getElementById('stage').hidden`, 'the projector');
    await screen('projector', `document.getElementById('stage').classList.remove('idle')`);
    await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); true`);
    await until(`document.getElementById('stage').hidden`, 'the main page again');
    srv.send({ type: 'error', message: 'The model stopped and was started again.' });
    srv.send({ type: 'behind', seconds: 20 });
    await until(`!document.getElementById('behind').hidden && !document.getElementById('error').hidden`, 'the warnings');
    await screen('warnings');
    await click('#toggle');
    await until(`document.getElementById('toggleText').textContent !== 'Stop'`, 'the end of the recording');

    // Four mics, the menu of one, and a phone's width.
    await open('', `(() => { const f = window.__fake; f.devices.push({ deviceId: 'mic-d', label: 'Conference table', groupId: 'g-d', audio: 'd' }); f.present.push('mic-d'); f.persist(); })()`);
    await ready();
    for (const [slot, id] of ['mic-a', 'mic-b', 'mic-c', 'mic-d'].entries()) {
      await until(`document.querySelectorAll('#mics select').length > ${slot}`, `Mic ${slot + 1}'s menu`);
      await pick(slot, id);
    }
    [0, 1, 2, 3].forEach((mic) => say(mic + 1, mic, ['Bună dimineața tuturor.', 'Bună dimineața.', 'Mă auziți bine?', 'Da, foarte bine.'][mic], mic * 4));
    await until(`document.querySelectorAll('#transcript .line').length === 4`, 'the four mics\' lines');
    await screen('four-mics');
    await click('#levels .level [aria-haspopup="menu"], #mics [aria-haspopup="menu"]');
    await until(`Boolean(document.querySelector('.mic-menu'))`, 'the mic\'s menu');
    await screen('mic-menu');
    await js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`);
    win.setContentSize(390, 844);
    await until('innerWidth === 390', 'a phone\'s width');
    await screen('phone');

    // Settings: a window high enough for all of it.
    win.setContentSize(1100, 3000);
    await until('innerHeight === 3000', 'the high window');
    await click('#openSettings');
    await screen('settings');
    await click('#newProfile');
    await screen('settings-new-profile');
    await click('#settingsClose');

    // The caption window, waiting for a recording.
    win.setContentSize(1000, 600);
    await open('?display');
    await until(`Boolean(document.querySelector('.stage-hint')?.textContent)`, 'the caption window');
    await sleep(400); // it asks the main window what it has; there is none
    await screen('captions-waiting', `document.getElementById('stage').classList.remove('idle')`);

    // ---------- the calibration ----------
    win.setContentSize(1100, 1000);
    const act = (name: string) => click(`#calibrate [data-act="${name}"]`);
    const key = (k: string) => js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true })); true`);
    const title = `document.querySelector('#calibrate .cal-title')?.textContent`;
    srv.analysisPlans.push({ lines: fakeAnalysis({}, { model: 'Parakeet TDT 0.6B v3' }).slice(0, 5), gapMs: 20, open: true }, { lines: fakeAnalysis(fakeSummary({
      verdict: 'own', pick: { vadThreshold: 0.35, silenceMs: 1100, minSpeechMs: 150 },
      counts: { room: { cut: 4, merged: 0, missed: 3, missedShort: 2, falseSegments: 1 }, pick: { cut: 1, merged: 0, missed: 1, missedShort: 0, falseSegments: 1 } },
      wer: { room: 0.12, pick: 0.05 }, findings: [{ code: 'own', missed: 2, cut: 3, merged: 0, werPoints: 7 }, { code: 'quiet-voice', db: 12 }] as any,
    })), gapMs: 20 });
    await open('?calibrate', `(() => {
      const f = window.__fake;
      f.devices.push({ deviceId: 'mic-cue', label: 'Reading mic', groupId: 'g-q', audio: 'cue' });
      f.present.push('mic-cue');
      f.persist();
      localStorage.setItem('mics', '[{"id":"mic-cue","label":"Reading mic"}]');
    })()`);
    await until(`document.querySelector('#calibrate [data-ref="micField"]')?.value === 'mic-cue' && document.querySelector('#calibrate [data-ref="meter"]')?.style.width`, 'the calibration\'s mic');
    await js(`(() => { const el = document.querySelector('#calibrate [data-ref="nameField"]'); el.value = 'Ștefan'; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await js('window.__say(0.8); true');
    await until(`document.querySelector('#calibrate [data-ref="check"]').textContent.startsWith('Se aude clar')`, 'the mic check');
    await screen('calibration-start');
    await until(`!document.querySelector('#calibrate [data-act="start"]').disabled`, 'Start');
    await act('start');
    await until(`${title} === 'Liniște, vă rog'`, 'the quiet part');
    await screen('calibration-quiet', `document.querySelector('#calibrate .cal-big').textContent = '10'`);
    await until(`Boolean(document.querySelector('#calibrate [data-act="skip"]'))`, 'the first sentence', 15000);
    await screen('calibration-sentence');
    const sentence = `document.querySelector('#calibrate .cal-count').textContent`;
    for (let i = 0; i < 40 && await js(`Boolean(document.querySelector('#calibrate [data-act="skip"]'))`); i++) {
      const before = await js(sentence);
      if (i < 15) { // the fewest it can calibrate with: read; the others skipped
        await js('window.__say(0.6); true');
        await sleep(1300);
        await key(' ');
      } else await key('s');
      await until(`${sentence} !== ${JSON.stringify(before)}`, 'the next sentence', 3000);
    }
    await until(`Boolean(document.querySelector('#calibrate [data-act="finish"]'))`, 'the free talk');
    await screen('calibration-talk', `document.querySelector('#calibrate [data-ref="talkCount"]').textContent = 'Vorbire liberă · 0:00 din 1:00'; document.querySelector('#calibrate [data-ref="clock"]').textContent = '0:00'`);
    await until(`!document.querySelector('#calibrate [data-act="finish"]').disabled`, 'Finish', 40000);
    await act('finish');
    await until(`document.querySelector('#calibrate [data-ref="work"] li:nth-child(3)')?.getAttribute('aria-current') === 'step'`, 'the analysis');
    await screen('calibration-analysing');
    await act('cancelAnalysis');
    await act('analyse');
    await until(`Boolean(document.querySelector('#calibrate .cal-result'))`, 'the result');
    win.setContentSize(1100, 1300);
    await until('innerHeight === 1300', 'a window high enough for the result');
    await screen('calibration-result');
    await act('saveProfile');
    await until(`!document.querySelector('#calibrate .cal-result')`, 'the profile saved');
    await screen('calibration-saved');

    // ---------- what they showed ----------
    const gone = COMPARE && fs.existsSync(APPROVED) ? fs.readdirSync(APPROVED).filter((f) => f.endsWith('.png') && !taken.includes(f.slice(0, -4))) : [];
    const words = ({ name, parts, before }: typeof report[number]) => (!before ? `${name}: no approved picture yet`
      : `${name}: ${parts.slice(0, 5).map((p) => `${p.what || 'the page'} (${p.pixels} pixels in ${p.width}×${p.height} at ${p.x},${p.y})`).join('; ')}${parts.length > 5 ? `; and ${parts.length - 5} more parts` : ''}`);
    /** One line for each screen whose four themes changed in the same places, so a long list stays readable. */
    const screens = () => {
      const byScreen = Map.groupBy(report, (r) => r.name.slice(0, r.name.indexOf(THEMES.find((theme) => r.name.endsWith(`-${theme}`))!) - 1));
      const places = (r: typeof report[number]) => `${r.before} ${r.parts.map((p) => `${p.what} ${p.x},${p.y}`).sort().join(' ')}`;
      return [...byScreen].flatMap(([name, of]) => (of.length === THEMES.length && new Set(of.map(places)).size === 1 ? [words({ ...of[0], name: `${name}, in all four themes` })] : of.map(words)));
    };
    fs.writeFileSync(path.join(OUT, 'index.html'), `<!doctype html><meta charset="utf-8"><title>Screens that changed</title>
<style>body{font:16px system-ui;margin:24px;background:#eee}img{max-width:32vw;border:1px solid #999;vertical-align:top}</style>
<h1>${report.length ? `${report.length} of ${taken.length} pictures changed` : `All ${taken.length} pictures are as approved`}</h1><p>Approved, now, and what changed (in red).</p>
${report.map((r) => `<h2>${words(r)}</h2>${r.before ? `<img src="${r.name}.approved.png"> ` : ''}<img src="${r.name}.png">${r.before ? ` <img src="${r.name}.changed.png">` : ''}`).join('\n')}\n`);
    fs.writeFileSync(path.join(OUT, 'pictures.json'), JSON.stringify({ system: process.platform, taken, changed: report.map((r) => r.name), gone }, null, 1));
    const PICT_01 = `${taken.length} pictures (${taken.length / THEMES.length} screens in the four themes) are as approved; a changed one is either a fault or needs approving (npm run pictures:approve)`;
    if (COMPARE) t.check('UI-PICT-01', PICT_01, !report.length && !gone.length && !errors.length, [...screens(), ...gone.map((f) => `${f}: approved, but no screen has this name now`), ...errors.map((e) => `the page reported: ${e}`)].join('\n    '));
    else t.skip('UI-PICT-01', PICT_01, `the approved pictures are Linux's; this system's are in ${OUT}, for the review`);

    // The comparison itself: a screen drawn twice is the same, and small faults put in on purpose are all found.
    win.setContentSize(1100, 800);
    await open();
    await ready();
    await js('window.__still = true');
    await click('[data-set-theme="simple-dark"]');
    const good = await picture();
    const same = changes(good, await picture());
    const faults: [what: string, css: string][] = [
      ['Start 1 px lower', '#toggle { position: relative; top: 1px }'],
      ['a label one shade darker', '#projector { color: #dcdcd8 !important }'],
      ['a letter in another font', '#openSettings { font-family: serif !important }'],
      ['a line that is gone', '.foot { visibility: hidden }'],
    ];
    const found: string[] = [];
    for (const [what, css] of faults) {
      const added = await win.webContents.insertCSS(css);
      const parts = changes(good, await picture());
      if (parts.length) found.push(`${what}: ${parts.reduce((sum, p) => sum + p.pixels, 0)} pixels`);
      await win.webContents.removeInsertedCSS(added);
    }
    t.check('UI-PICT-02', 'the comparison itself: a screen drawn twice is the same, and four small faults put in on purpose are all found',
      !same.length && found.length === faults.length, `${same.length} differences when drawn twice; ${found.join('; ')}`);
  } catch (err: any) {
    t.check('UI-RUN', 'the pictures run finished', false, [err.stack, `after ${taken.at(-1)}`, ...errors].join('\n    '));
    await picture().then((p) => fs.writeFileSync(path.join(OUT, 'stopped-here.png'), nativeImage.createFromBitmap(p.data, p).toPNG())).catch(() => {});
  } finally {
    win.destroy();
    await srv.close();
    fs.rmSync(VOICES, { recursive: true, force: true });
    t.finish();
    app.exit((process.exitCode ?? 0) as number);
  }
});
