// Builds the user manual in docs/manual/: screenshots of the page, then one PDF per language from
// manual.<lang>.html. The page runs against its own server with the UI test's fake microphones
// (test/ui/preload.cjs) and the synthetic test voices, so it never touches a real microphone, the saved settings
// or the transcripts. Kept up to date by the user-manual skill (.claude/skills/user-manual/SKILL.md).
//
//   npm run manual                  screenshots, then the PDFs
//   npm run manual -- --pdf-only    only the PDFs, from the screenshots already there (e.g. a new version number)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron'; // in Node this is the path to the Electron binary
import { ROOT, FIXTURE, startServer, speakers, loadWav, saveWav, scratch, silence, concat, sleep } from '../test/helpers.ts';

const DIR = path.join(ROOT, 'docs', 'manual');
const IMG = path.join(DIR, 'img');
const LANGS = ['en', 'ro'];
const MODEL = 'canary-1b-v2'; // the desktop app's default, so the screenshots show what users see
const pdfName = (lang: string) => `Live-Transcriber-Manual-${lang.toUpperCase()}.pdf`;
const log = (line: string, fd = 1) => fs.writeSync(fd, `${line}\n`); // console output still buffered is lost at app.exit()

// Device names as a user might see them; ids and voices are the preload's (mic-a is behind "System default").
const DEVICES = {
  devices: [
    { deviceId: 'mic-a', label: 'Built-in Microphone', groupId: 'g-a', audio: 'a' },
    { deviceId: 'mic-b', label: 'Wireless Mic', groupId: 'g-b', audio: 'b' },
    { deviceId: 'mic-c', label: 'USB Microphone', groupId: 'g-c', audio: 'c' },
    { deviceId: 'out-laptop', kind: 'audiooutput', label: 'Built-in Speakers', groupId: 'g-ol' },
    { deviceId: 'out-bt', kind: 'audiooutput', label: 'Room Speaker', groupId: 'g-ob' },
  ],
  present: ['mic-a', 'mic-b', 'mic-c', 'out-laptop', 'out-bt'],
  rates: {},
};

if (typeof electron === 'string') {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_BIN: process.execPath };
  delete env.ELECTRON_RUN_AS_NODE; // set inside VS Code's terminal; it would turn Electron into plain Node
  spawn(electron, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: 'inherit', env }).on('exit', (code) => process.exit(code ?? 1));
} else {
  const { app } = electron;
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
  app.commandLine.appendSwitch('force-device-scale-factor', '2'); // sharp in print
  app.on('window-all-closed', () => {}); // keep running between the screenshots and the PDFs
  app.whenReady().then(async () => {
    try {
      if (!process.argv.includes('--pdf-only')) await screenshots();
      await pdfs();
    } catch (err: any) {
      log(err.stack, 2);
      process.exitCode = 1;
    }
    app.exit((process.exitCode ?? 0) as number); // set to 1 above, or unset
  });
}

async function screenshots() {
  const { BrowserWindow, session, nativeTheme } = electron;
  if (!fs.existsSync(path.join(ROOT, 'models', 'canary-1b-v2-Q8_0.gguf'))) throw new Error(`the screenshots need ${MODEL}: npm run setup`);
  session.defaultSession.setPermissionRequestHandler((wc, p, cb) => cb(true));
  session.defaultSession.setPermissionCheckHandler(() => true);
  nativeTheme.themeSource = 'light'; // prints better than a dark theme: with no theme chosen, the page shows Simple light
  fs.mkdirSync(IMG, { recursive: true });

  // The fake mics read their voices (all three must exist) from here on every page load, so a shot can change them
  // before opening.
  const voices = scratch('manual-voices');
  const { A, B } = speakers();
  const voice = (file: string, samples: Float32Array) => saveWav(path.join(voices, `${file}.wav`), samples);
  // The test voice twice, so a slower computer still shows a live line under two final ones.
  voice('a', concat(loadWav(FIXTURE), silence(1), loadWav(FIXTURE)));
  voice('b', B);
  voice('c', A);
  // Two made-up profiles for section 4, in the server's own scratch files: Ana, calibrated on Mic 2 and given to it,
  // and Mihai. The room stays on the same settings for every mic until the mic-menu shot turns on each mic its own.
  const seed = scratch('manual-profiles');
  const at = '2026-12-20T10:00:00.000Z';
  fs.writeFileSync(path.join(seed, 'profiles.json'), JSON.stringify({ version: 1, profiles: [
    { id: 'p-ana', name: 'Ana', tuning: { vadThreshold: 0.35, silenceMs: 1200, minSpeechMs: 150, maxSegmentSec: 20 }, model: null, created: at, updated: at,
      calibration: { at, mic: 1, noiseDb: -62, speechAboveNoiseDb: 28, verdict: 'own', model: MODEL } },
    { id: 'p-mihai', name: 'Mihai', tuning: { vadThreshold: 0.5, silenceMs: 700, minSpeechMs: 250, maxSegmentSec: 15 }, model: null, created: at, updated: at },
  ] }));
  fs.writeFileSync(path.join(seed, 'settings.json'), JSON.stringify({ micProfiles: [null, 'p-ana'] }));
  const server = await startServer({ model: MODEL, env: { PROFILES_FILE: path.join(seed, 'profiles.json'), SETTINGS_FILE: path.join(seed, 'settings.json') } });
  const width = 1200; // the desktop window's size
  const win = new BrowserWindow({
    width,
    height: 540, // short, so the transcript has little empty space
    show: false,
    webPreferences: {
      preload: path.join(ROOT, 'test', 'ui', 'preload.cjs'),
      contextIsolation: false,
      sandbox: false,
      backgroundThrottling: false,
      additionalArguments: [`--ui-speakers=${voices}`],
    },
  });
  // A script that throws in the page comes back as Electron's bare "Script failed to execute": say which one.
  const js = (code: string) => win.webContents.executeJavaScript(code).catch((err) => {
    throw new Error(`${err.message}: ${code.slice(0, 160)}`);
  });
  const until = async (code: string, ms = 40000) => {
    const t0 = Date.now();
    while (!(await js(code))) {
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${code}`);
      await sleep(150);
    }
  };
  const open = async () => {
    await win.loadURL(server.url);
    await js(`localStorage.clear(); sessionStorage.clear(); sessionStorage.setItem('__fake', ${JSON.stringify(JSON.stringify(DEVICES))})`);
    await win.loadURL(server.url);
    await until(`document.getElementById('status').dataset.state === 'ready' && document.querySelectorAll('#mics select').length > 1`);
    // The projector view asks for real full screen, which would take over this computer's display.
    await js(`document.documentElement.requestFullscreen = () => Promise.reject(new Error('not in the manual')); true`);
    // The footer names the transcript's file, in the test server's scratch folder: not for the manual.
    await js(`document.getElementById('file').style.visibility = 'hidden'`);
    await sleep(300);
  };
  const choose = (sel: string, value: string) => js(`(() => { const s = document.querySelector(${JSON.stringify(sel)}); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change')); })()`);
  const click = (id: string) => js(`document.getElementById('${id}').click()`);
  const finals = (mic?: number) => `document.querySelectorAll('#transcript .line:not(.partial)${mic ? `[data-mic="${mic}"]` : ''}').length`;
  const live = `document.querySelector('#transcript .line.partial')`;
  // Numbered markers on the controls the manual's list explains: [selector, number, dx, dy from the top-left corner],
  // or with 'r' after them, dx from the right edge.
  const badges = (marks: (string | number)[][]) => js(`(() => {
    for (const [sel, n, dx = -11, dy = -11, from = 'l'] of ${JSON.stringify(marks)}) {
      const r = document.querySelector(sel).getBoundingClientRect();
      const left = (from === 'r' ? r.right : r.left) + dx;
      const b = document.createElement('span');
      b.textContent = n;
      b.style.cssText = 'position:fixed;z-index:9999;width:22px;height:22px;border-radius:50%;background:#7c3aed;color:#fff;'
        + 'font:700 13px/22px system-ui,sans-serif;text-align:center;box-shadow:0 0 0 2px #fff;'
        + 'top:' + (r.top + dy) + 'px;left:' + left + 'px';
      document.body.append(b);
    }
  })()`);
  /** Saves a PNG of the window, or of the area around the elements matching sel (pad px of margin). */
  const shot = async (name: string, sel?: string, pad = 14) => {
    // A page change shows in a capture only after the next paint.
    await js('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
    await sleep(150);
    const rect = sel
      ? await js(`(() => {
          const rs = [...document.querySelectorAll(${JSON.stringify(sel)})].map((e) => e.getBoundingClientRect());
          const x = Math.max(0, Math.min(...rs.map((r) => r.left)) - ${pad}), y = Math.max(0, Math.min(...rs.map((r) => r.top)) - ${pad});
          const right = Math.min(innerWidth, Math.max(...rs.map((r) => r.right)) + ${pad}), bottom = Math.min(innerHeight, Math.max(...rs.map((r) => r.bottom)) + ${pad});
          return { x: Math.floor(x), y: Math.floor(y), width: Math.ceil(right - x), height: Math.ceil(bottom - y) };
        })()`)
      : undefined;
    const image = await win.webContents.capturePage(rect);
    fs.writeFileSync(path.join(IMG, `${name}.png`), image.toPNG());
    log(`  img/${name}.png`);
  };
  const page = '.bar, .controls, .settings, .transcript'; // the header, the controls' column and the transcript
  /** The window as tall as the controls' column, so a picture shows all of it and the transcript has little empty space. */
  const fit = async () => {
    win.setContentSize(width, 540);
    await sleep(150);
    const column = await js(`Math.ceil(document.querySelector('.side').getBoundingClientRect().bottom) + 20`); // a little room under it
    win.setContentSize(width, Math.max(540, column));
    await sleep(300);
  };

  try {
    // One mic, a recording as people see it: final lines, a live line, every control numbered.
    await open();
    await click('toggle');
    await until(`${finals()} >= 2 && ${live}`);
    await fit();
    // #mics and #levels have no box of their own (display: contents): the marks go on Mic 1's menu and its meter. The
    // three ticks' marks stand right of their labels, the status's left of it, the theme's at the swatches' right end.
    await badges([['#toggle', 1], ['#projector', 2], ['#openSettings', 3], ['#mics .field:first-child select', 4], ['#levels .meter', 5, -11, -16],
      ['#model', 6], ['#speaker', 7], ['label:has(#noise)', 8, 150, 0], ['label:has(#saveAudio)', 9, 150, 0], ['label:has(#steadyLive)', 10, 150, 0],
      ['#copy', 11], ['#status', 12, -30, -2], ['.bar .theme-pick', 13, -4, 1, 'r']]);
    await shot('main', page);
    await click('toggle');

    // Two people taking turns, one mic each: the buttons, the mics' rows and the lines, without the options.
    voice('a', A);
    voice('b', concat(silence(7.5), B));
    await open();
    await choose('#mics .field:last-child select', 'mic-b');
    await click('toggle');
    await until(`${finals(1)} >= 1 && ${finals(2)} >= 2 && !${live}`);
    await fit();
    await shot('two-mics', '.controls, .mic-list, .work-head, #transcript .line', 12); // 12: none of the header

    // The same lines as captions.
    await js(`document.documentElement.style.overflow = 'hidden'`); // no page scrollbar behind the captions
    win.setContentSize(width, 675); // 16:9, like a projector
    await click('projector');
    await sleep(500);
    await js(`document.getElementById('stage').dispatchEvent(new MouseEvent('mousemove', { bubbles: true }))`);
    await shot('projector');
    await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); document.documentElement.style.overflow = ''`);
    win.setContentSize(width, 540);
    await click('toggle');

    // Each mic its own, chosen in Settings: Mic 2 gets Ana (the seeded settings), and its profile button opens the
    // mic's menu.
    await click('openSettings');
    await js(`document.querySelector('[data-mic-mode="perMic"]').click()`);
    await until(`document.querySelector('#mics .field[data-slot="2"] .mic-prof')`, 8000);
    await click('settingsClose');
    await fit();
    await js(`document.querySelector('#mics .field[data-slot="2"] .mic-prof').click()`);
    await until(`document.querySelector('.mic-menu')`, 4000);
    await shot('mic-menu', '#mics .field[data-slot="2"], .mic-menu', 1); // 1: none of the options under the menu
    await js(`document.querySelector('.mic-menu').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    win.setContentSize(width, 540);

    // A speaker chosen before Start: the volume slider appears (and the meter moves, for a sound check). Back to the same
    // settings for every mic first, so the mic's row looks as it does for most people.
    await click('openSettings');
    await js(`document.querySelector('[data-mic-mode="shared"]').click()`);
    await until(`!document.querySelector('#mics .mic-prof')`, 8000);
    await click('settingsClose');
    voice('a', loadWav(FIXTURE));
    await open();
    await choose('#speaker', 'out-bt');
    await until(`parseFloat(document.querySelector('#levels .meter-fill').style.width) > 5`, 8000);
    await fit();
    await shot('speaker', '.field-speaker, #speakerVolumeField'); // the speaker and its volume
  } finally {
    win.destroy();
    await server.stop();
    fs.rmSync(voices, { recursive: true, force: true });
    fs.rmSync(seed, { recursive: true, force: true });
  }
}

async function pdfs() {
  const { BrowserWindow } = electron;
  const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const date = new Date().toISOString().slice(0, 10);
  const win = new BrowserWindow({ show: false });
  for (const lang of LANGS) {
    await win.loadFile(path.join(DIR, `manual.${lang}.html`));
    await win.webContents.executeJavaScript(`(() => {
      document.querySelectorAll('[data-version]').forEach((e) => (e.textContent = ${JSON.stringify(version)}));
      document.querySelectorAll('[data-date]').forEach((e) => (e.textContent = ${JSON.stringify(date)}));
    })()`);
    const pdf = await win.webContents.printToPDF({
      pageSize: 'A4',
      printBackground: true,
      margins: { top: 0.6, bottom: 0.7, left: 0.7, right: 0.7 },
      displayHeaderFooter: true,
      headerTemplate: '<span></span>',
      footerTemplate: `<div style="width:100%;font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;font-size:8px;color:#888;text-align:center">Live Transcriber ${version} · <span class="pageNumber"></span> / <span class="totalPages"></span></div>`,
      generateDocumentOutline: true,
      generateTaggedPDF: true,
    });
    fs.writeFileSync(path.join(DIR, pdfName(lang)), pdf);
    log(`  ${pdfName(lang)} (${Math.round(pdf.length / 1024)} KB)`);
  }
  win.destroy();
  // STATIC-05 compares this with package.json, so a new version cannot ship with an old manual.
  fs.writeFileSync(path.join(DIR, 'manual.json'), `${JSON.stringify({ version, date }, null, 2)}\n`);
}
