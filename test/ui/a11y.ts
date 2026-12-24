// The page's screens against the accessibility rules a program can judge (axe-core: WCAG 2.2, levels A and AA): text
// with too little contrast, a control without a name, a role used wrongly. In each of the four themes, on the stand-in
// server, so no model is needed. What a program cannot judge (does the order of Tab make sense, do the words) stays
// with the visual review (TESTING.md §8.1).
//
//   npm run test:a11y          (or: npx electron test/ui/a11y.ts; needs ELECTRON_RUN_AS_NODE unset)
import { app, BrowserWindow, session } from 'electron';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { ROOT, speakers, saveWav, scratch, sleep, suite, fakeServer } from '../helpers.ts';
import { config } from '../../lib/config.ts';
import { tuningFrom, TUNING } from '../../lib/tuning.ts';

/** The part of axe.run()'s result used here. */
interface AxeResult {
  passes: number;
  violations: { id: string; help: string; nodes: string[] }[];
}

const THEMES = ['simple-dark', 'simple-light', 'sens-dark', 'sens-light'];
const VOICES = scratch('a11y-voices');
const { A, B } = speakers();
for (const [file, voice] of [['a.wav', A], ['b.wav', B], ['c.wav', A]] as const) saveWav(path.join(VOICES, file), voice);
const axe = fs.readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
app.on('window-all-closed', () => {});
const t = suite('a11y');

app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((wc, p, cb) => cb(true));
  session.defaultSession.setPermissionCheckHandler(() => true);
  session.defaultSession.setSpellCheckerLanguages([]); // Chromium would fetch a spelling dictionary from Google (as desktop/main.ts)
  const values = tuningFrom(config);
  const srv = await fakeServer({ greet: [{ type: 'tuning', values, defaults: values, ranges: TUNING }, {
    type: 'micSettings', mode: 'perMic', assign: ['ana', null, null, null], profiles: [{ id: 'ana', name: 'Ana', tuning: values, model: null }],
  }] as any[] });
  const win = new BrowserWindow({
    width: 1200,
    height: 840,
    show: false,
    webPreferences: { preload: path.join(ROOT, 'test', 'ui', 'preload.cjs'), contextIsolation: false, sandbox: false, additionalArguments: [`--ui-speakers=${VOICES}`] },
  });
  const js = <T = any>(code: string): Promise<T> => win.webContents.executeJavaScript(code);
  const until = async (code: string, what: string) => {
    for (const t0 = Date.now(); Date.now() - t0 < 10000; await sleep(50)) if (await js(code)) return;
    throw new Error(`waited 10 s for ${what}`);
  };
  const calm = () => until('document.getAnimations().every((a) => a.playState !== "running" || a.effect.getComputedTiming().endTime === Infinity)', 'the animations to end'); // a colour half-way through its change is no colour of the theme
  const open = async (query = '') => {
    await win.loadURL(srv.url + query);
    await win.webContents.executeJavaScript(axe + '; true');
  };
  const scan = async (): Promise<AxeResult> => {
    await calm();
    return js(`axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] }).then((r) => ({
      passes: r.passes.length, violations: r.violations.map((v) => ({ id: v.id, help: v.help, nodes: v.nodes.map((n) => n.html.slice(0, 120)) })) }))`);
  };
  /** The main page with everything it can show: two mics, final and live lines, both warnings. */
  const fill = async () => {
    await until(`document.getElementById('status').dataset.state === 'ready' && document.querySelectorAll('#mics select').length > 1`, 'the page');
    await js(`(() => { const s = document.querySelectorAll('#mics select')[1]; s.value = 'mic-b'; s.dispatchEvent(new Event('change')); return true; })()`);
    srv.send({ type: 'final', id: 1, mic: 0, text: 'Bună ziua, vă mulțumesc că ați venit.', start: 1, end: 4, model: 'fake', ms: 30 });
    srv.send({ type: 'final', id: 2, mic: 1, text: 'Și eu vă mulțumesc.', start: 3, end: 6, model: 'fake', ms: 30 });
    srv.send({ type: 'partial', id: 3, mic: 0, text: 'astăzi vorbim despre', start: 7 });
    srv.send({ type: 'error', message: 'A test problem.' });
    srv.send({ type: 'behind', seconds: 20 });
    await until(`document.querySelectorAll('#transcript .line').length === 3 && !document.getElementById('behind').hidden`, 'the lines');
  };
  try {
    const found = new Map<string, Set<string>>(); // violation -> the screens it is on
    const screens: string[] = [];
    const judge = async (screen: string) => {
      const { passes, violations } = await scan();
      if (!passes) throw new Error(`${screen}: axe checked nothing`);
      screens.push(screen);
      for (const v of violations) {
        for (const node of v.nodes) {
          const what = `${v.help} (${v.id}): ${node}`;
          (found.get(what) ?? found.set(what, new Set()).get(what) as Set<string>).add(screen);
        }
      }
    };
    for (const theme of THEMES) {
      await open();
      await js(`document.querySelector('.bar [data-set-theme="${theme}"]').click(); true`);
      await fill();
      await judge(`main ${theme}`);
      await js(`document.getElementById('openSettings').click(); true`);
      await judge(`settings ${theme}`);
      await js(`document.getElementById('newProfile').click(); true`);
      await judge(`a new profile ${theme}`);
      await js(`document.getElementById('settingsClose').click(); document.getElementById('projector').click(); true`);
      await judge(`projector ${theme}`);
      await open('?calibrate');
      await until(`document.getElementById('calibrate').childElementCount > 0`, 'the calibration');
      await judge(`calibration ${theme}`);
    }
    t.check('UI-A11Y-01', `${screens.length} screens (main, Settings, a new profile, the projector, the calibration's first; in the four themes) break none of the WCAG 2.2 A and AA rules a program can judge`,
      found.size === 0, [...found].map(([what, on]) => `${what} [${[...on].join(', ')}]`).join('\n    '));

    // The check itself: a fault put in on purpose is found.
    await open();
    await fill();
    await js(`document.getElementById('copy').textContent = ''; document.getElementById('privacy').style.color = getComputedStyle(document.body).backgroundColor; true`);
    const planted = (await scan()).violations.map((v) => v.id).sort();
    t.check('UI-A11Y-02', 'the accessibility check itself: a button without a name and text in the background\'s colour, put in on purpose, are both found',
      planted.includes('button-name') && planted.includes('color-contrast'), planted.join(', '));
  } catch (err: any) {
    t.check('UI-RUN', 'the accessibility run finished', false, err.stack);
  } finally {
    win.destroy();
    await srv.close();
    fs.rmSync(VOICES, { recursive: true, force: true });
    t.finish();
    app.exit((process.exitCode ?? 0) as number);
  }
});
