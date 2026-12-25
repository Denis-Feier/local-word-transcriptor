// The page in Chromium (Electron, the same engine as the desktop app), driven like a person would, with fake
// microphones that play the test speakers (preload.cjs). Starts its own servers. Screenshots go to UI_OUT
// (default: a temp folder, printed at the end) for a person or an AI to look at.
//
//   npm run test:ui          (or: npx electron test/ui/run.ts; needs ELECTRON_RUN_AS_NODE unset)
import { app, BrowserWindow, session, nativeTheme } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, SR, FIXTURE, startServer, speakers, loadWav, saveWav, scratch, sleep, suite, fakeElevenLabs, fakeServer, fakeAnalysis, fakeSummary } from '../helpers.ts';
import { FOUR_MIC_ROOM, Room, fourMicRoom } from '../meeting.ts';
import type { FakeElevenLabs, FakeServer, StartServerOptions, TestServer } from '../../types/test.ts';

const OUT = process.env.UI_OUT ?? scratch('ui');
fs.mkdirSync(OUT, { recursive: true });
const SPEAKERS = scratch('ui-speakers');
const { A, B } = speakers();
saveWav(path.join(SPEAKERS, 'a.wav'), A);
saveWav(path.join(SPEAKERS, 'b.wav'), B);
saveWav(path.join(SPEAKERS, 'c.wav'), loadWav(FIXTURE).subarray(Math.round(13.4 * SR))); // a third voice: the last sentence
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
const t = suite('ui');

app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((wc, p, cb) => cb(true));
  session.defaultSession.setPermissionCheckHandler(() => true);
  session.defaultSession.setSpellCheckerLanguages([]); // Chromium would fetch a spelling dictionary from Google (as desktop/main.ts)
  const servers: TestServer[] = [];
  const serve = async (opts?: StartServerOptions) => {
    const s = await startServer(opts);
    servers.push(s);
    return s;
  };
  let server = null as unknown as TestServer; // started after the theme checks, which need no model
  const scratchDirs: string[] = [];
  const fakes: (FakeElevenLabs | FakeServer)[] = [];
  const pageErrors: string[] = [];
  const newWindow = (width = 1100, height = 900, voices = SPEAKERS) => {
    const w = new BrowserWindow({
      width,
      height,
      show: false,
      // contextIsolation off so the preload can replace the page's microphone APIs. The desktop app runs the same
      // page isolated and sandboxed; the page itself needs neither Node nor the preload.
      webPreferences: { preload: path.join(ROOT, 'test', 'ui', 'preload.cjs'), contextIsolation: false, sandbox: false, additionalArguments: [`--ui-speakers=${voices}`] },
    });
    w.webContents.on('console-message', (e) => e.level === 'error' && pageErrors.push(e.message));
    return w;
  };
  const win = newWindow();
  const js = (code, w = win) => w.webContents.executeJavaScript(code);
  /**
   * A page hears of the system's new appearance with its next frame, and a hidden window may not draw one for seconds
   * (measured 2026-12-24: 5 of 10 changes unheard after 3 s; with a picture asked for, all within 0.1 s).
   */
  const frame = (w = win) => w.webContents.capturePage().catch(() => {});
  // capturePage now and then fails with UnknownVizError (Chromium's compositor, not the page; 2 of 6 runs on
  // 2026-11-01, each time at another screenshot). Retry; a screenshot that still fails is left out of the visual
  // review (§8.1) instead of ending the run before the remaining checks.
  const shot = async (name, w = win) => {
    for (let attempt = 1; ; attempt++) {
      try {
        // A hidden window can hand back the last frame it painted, from before the latest steps: repaint it first.
        w.webContents.invalidate();
        await sleep(150);
        return fs.writeFileSync(path.join(OUT, `${name}.png`), (await w.webContents.capturePage()).toPNG());
      } catch (err: any) {
        if (attempt === 3) return console.log(`screenshot ${name}.png not taken: ${err.message}`);
        await sleep(500);
      }
    }
  };
  const state = (w = win) => js(`(() => ({
    fields: [...document.querySelectorAll('#mics .field')].map((f) => ({ name: f.querySelector('span').textContent, value: f.querySelector('select').value, text: f.querySelector('select').selectedOptions[0]?.text, options: [...f.querySelector('select').options].map((o) => o.value + (o.disabled ? ':off' : '')), dot: f.dataset.mic ?? null })),
    levels: [...document.querySelectorAll('#levels .level')].map((l) => ({ who: l.querySelector('.who').textContent, state: l.querySelector('.speaking').textContent, width: parseFloat(l.querySelector('.meter-fill').style.width) || 0, mute: l.querySelector('.mute').textContent })),
    lines: [...document.querySelectorAll('#transcript .line')].map((l) => ({ mic: l.dataset.mic ?? null, who: l.querySelector('.who').textContent, text: l.querySelector('.text').textContent, partial: l.classList.contains('partial'), overlap: l.classList.contains('overlap'), color: getComputedStyle(l.querySelector('.text')).color, label: getComputedStyle(l.querySelector('.who')).color, caret: getComputedStyle(l.querySelector('.text'), '::after').backgroundColor })),
    liveGrey: getComputedStyle(document.documentElement).getPropertyValue('--partial').trim(), // the theme's colour for live text, as the stylesheet has it (#rrggbb)
    error: document.getElementById('error').hidden ? '' : document.getElementById('error').textContent,
    recording: document.getElementById('toggleText').textContent === 'Stop',
    status: document.getElementById('status').dataset.state,
    models: [...document.getElementById('model').options].map((o) => o.text),
    copyDisabled: document.getElementById('copy').disabled,
    separation: document.getElementById('tune-crosstalkDb')?.disabled,
    file: document.getElementById('file').textContent,
    maxMics: document.querySelectorAll('#mics select').length,
  }))()`, w);
  const waitFor = async (cond, ms = 15000, w = win) => {
    const t0 = Date.now();
    for (;;) {
      const s = await state(w);
      if (cond(s) || Date.now() - t0 > ms) return s;
      await sleep(200);
    }
  };
  const pick = (slot, value) => js(`(() => { const s = document.querySelectorAll('#mics select')[${slot}]; s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change')); })()`);
  const unplug = (id) => js(`(() => { const f = window.__fake; f.present = f.present.filter((x) => x !== '${id}'); const t = f.tracks['${id}']; if (t && t.readyState === 'live') { t.stop(); t.dispatchEvent(new Event('ended')); } navigator.mediaDevices.dispatchEvent(new Event('devicechange')); })()`);
  const plug = (id) => js(`(() => { const f = window.__fake; if (!f.present.includes('${id}')) f.present.push('${id}'); navigator.mediaDevices.dispatchEvent(new Event('devicechange')); })()`);
  const click = (id) => js(`document.getElementById('${id}').click()`);
  const key = (k) => js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)} }))`);
  const open = async (s = server, w = win) => {
    await w.loadURL(`http://127.0.0.1:${s.port}/`);
    await js('localStorage.clear(); sessionStorage.clear()', w);
    await w.loadURL(`http://127.0.0.1:${s.port}/`);
    // Ready, and the mic menus built from the server's mic limit (sent right after the status).
    return waitFor((x) => x.status === 'ready' && x.maxMics >= 1, 10000, w).then(() => sleep(300)).then(() => state(w));
  };
  const finals = (s) => s.lines.filter((l) => !l.partial);
  // Counts the caption updates the main window sends to caption windows (a second channel in the same page hears them).
  const tapCaptions = `window.__captions = 0; window.__tap = new BroadcastChannel('transcriber-captions'); window.__tap.onmessage = (e) => e.data?.type === 'snapshot' && window.__captions++; true`;
  const captionHint = (w) => js(`(() => { const h = document.querySelector('.stage-hint'); return h.hidden ? '' : h.textContent; })()`, w);
  const until = async (fn, ms) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await fn()) return true;
    return false;
  };
  /** Gives a window's page this size, and waits until the page has heard of it: with its next frame, which a hidden window may not draw for long. A menu closes on it. */
  const resize = async (w, width, height) => {
    await js(`window.__size = ''; addEventListener('resize', () => (window.__size = innerWidth + ' ' + innerHeight)); true`, w);
    w.setContentSize(width, height);
    await until(async () => (await frame(w), (await js('window.__size', w)) === `${width} ${height}`), 3000);
  };
  const closeWindow = (w) => new Promise((resolve) => (w.once('closed', resolve), w.close())); // close() lets the page say goodbye

  try {
    // ---------- the four themes (#77), on a stand-in server: they need no model, so they run first ----------
    const shelf = await fakeServer(); // an origin of its own: its own saved theme and caption channel
    fakes.push(shelf);
    const tw = newWindow(1100, 800);
    const cw = newWindow(1000, 600); // its caption window
    const look = (w = tw) => js(`(() => {
      const css = (sel, prop, pseudo) => { const el = document.querySelector(sel); return el ? getComputedStyle(el, pseudo)[prop] : null; };
      const hint = document.querySelector('.stage-hint');
      return {
        theme: document.documentElement.dataset.theme, stored: localStorage.getItem('theme'), light: matchMedia('(prefers-color-scheme: light)').matches,
        checked: [...document.querySelectorAll('[data-set-theme][aria-checked="true"]')].map((e) => e.dataset.setTheme),
        meta: document.querySelector('meta[name="theme-color"]')?.content ?? null,
        page: css('body', 'backgroundColor'), header: css('.bar', 'backgroundColor'), headerLogo: css('.bar .logo', 'display'),
        stage: css('.stage', 'backgroundColor'), toolbar: css('.stage-toolbar', 'backgroundColor'), stageTheme: document.getElementById('stage').dataset.theme ?? null,
        band: css('.stage-brand', 'display'), bandShare: document.querySelector('.stage-brand').getBoundingClientRect().height / innerHeight,
        corner: css('.stage-status', 'display'), hintLogo: css('.stage-hint .logo', 'display'), hintLogoColor: css('.stage-hint .logo', 'backgroundColor'),
        hint: hint.hidden ? '' : hint.textContent,
        captions: [...document.querySelectorAll('.stage-line:not(.placeholder)')].map((l) => ({ mic: l.dataset.mic ?? null, who: l.dataset.who ?? null, before: getComputedStyle(l, '::before').content, color: getComputedStyle(l).color, older: l.classList.contains('older') })),
        coloursMenu: Boolean(document.getElementById('displayTheme')), coloursButton: Boolean(document.querySelector('[data-action="theme"]')),
        firstSection: document.querySelector('#settings .drawer-section h3')?.textContent ?? null,
      };
    })()`, w);
    const openShelf = async (w = tw) => {
      await w.loadURL(shelf.url);
      await js('localStorage.clear(); sessionStorage.clear()', w);
      await w.loadURL(shelf.url);
      return waitFor((x) => x.status === 'ready' && x.maxMics >= 2, 10000, w);
    };
    const settled = (w = tw) => until(() => js('document.getAnimations().length === 0', w), 3000); // colours fade in 0.5 s
    const choose = (selector, w = tw) => js(`document.querySelector(${JSON.stringify(selector)}).click()`, w);
    const press = (k, w = tw) => js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)} }))`, w);
    const say = (id, mic, text) => shelf.send({ type: 'final', id, text, start: id * 4, end: id * 4 + 3, mic, model: 'fake', ms: 1 });

    nativeTheme.themeSource = 'dark';
    await openShelf();
    const firstDark = await look();
    nativeTheme.themeSource = 'light';
    await until(async () => {
      await frame(tw);
      return (await look()).theme !== 'simple-dark';
    }, 3000);
    const followed = await look();
    await tw.loadURL(shelf.url);
    await waitFor((x) => x.status === 'ready', 10000, tw);
    const firstLight = await look();
    t.check('UI-THEME-01', 'first run (nothing chosen): Simple dark on a dark system, Simple light on a light one, also when the system changes while the page is open and before the first paint after a reload; nothing is stored',
      firstDark.theme === 'simple-dark' && firstDark.page === 'rgb(20, 20, 18)' && followed.theme === 'simple-light' && firstLight.theme === 'simple-light' && firstLight.page === 'rgb(246, 245, 242)'
        && [firstDark, followed, firstLight].every((x) => x.stored === null && x.checked.length === 3),
      `dark system ${firstDark.theme}, turned light ${followed.theme} (the page sees ${followed.light ? 'light' : 'dark'}), reloaded ${firstLight.theme}; stored ${firstLight.stored}`);

    await choose('.bar [data-set-theme="sens-dark"]');
    const sensDark = await look();
    t.check('UI-THEME-02', 'a header swatch switches the theme in one click: SENS dark on <html>, the deep-green header with the logo, stored, ticked in the header, the projector toolbar and Settings, named as the window colour',
      sensDark.theme === 'sens-dark' && sensDark.stored === '"sens-dark"' && sensDark.checked.join() === 'sens-dark,sens-dark,sens-dark' && sensDark.header === 'rgb(12, 81, 24)'
        && sensDark.page === 'rgb(14, 21, 18)' && sensDark.headerLogo === 'block' && sensDark.meta === '#0E1512',
      JSON.stringify({ theme: sensDark.theme, stored: sensDark.stored, checked: sensDark.checked, header: sensDark.header, logo: sensDark.headerLogo, meta: sensDark.meta }));

    // Romanian letters in the SENS fonts, which the page brings itself: ă, ș and ț are only in the latin-ext files.
    say(1, 0, 'Bună ziua, astăzi vorbim despre țară și școală.');
    say(2, 0, 'Mulțumesc pentru răbdare.');
    await sleep(400);
    const fonts = await js(`document.fonts.ready.then(() => ({
      files: performance.getEntriesByType('resource').map((e) => new URL(e.name)).filter((u) => u.pathname.startsWith('/fonts/')).map((u) => u.pathname.slice(7)),
      away: performance.getEntriesByType('resource').map((e) => new URL(e.name)).filter((u) => u.origin !== location.origin).map((u) => u.host),
      spartan: document.fonts.check('16px "League Spartan"', 'ășț'), oswald: document.fonts.check('600 16px Oswald', 'START'), // the buttons are in capitals
      body: getComputedStyle(document.querySelector('#transcript .text')).fontFamily, button: getComputedStyle(document.getElementById('toggle')).fontFamily,
    }))`, tw);
    t.check('UI-THEME-08', 'SENS fonts: the transcript is in League Spartan, ă, ș and ț load its latin-ext file, the buttons Oswald; every file comes from the app itself (offline)',
      /^"League Spartan"/.test(fonts.body) && /^Oswald/.test(fonts.button) && fonts.files.includes('league-spartan-latin-ext-400-normal.woff2')
        && fonts.files.includes('oswald-latin-600-normal.woff2') && fonts.spartan && fonts.oswald && !fonts.away.length,
      `text ${fonts.body.split(',')[0]}, buttons ${fonts.button.split(',')[0]}; loaded ${fonts.files.join(', ')}; ready: League Spartan ${fonts.spartan}, Oswald ${fonts.oswald}${fonts.away.length ? `; from elsewhere: ${fonts.away.join(', ')}` : ''}`);

    // The projector: one mic gives plain captions; with two mics they take the speaker colours, a set per dark or light.
    await js(`document.getElementById('projector').click()`, tw);
    await sleep(500);
    const oneMic = await look();
    await js(`(() => { const s = document.querySelectorAll('#mics select')[1]; s.value = 'mic-b'; s.dispatchEvent(new Event('change')); })()`, tw);
    await sleep(300);
    say(3, 0, 'Atunci rămâne stabilit: plecăm în august.');
    say(4, 1, 'Eu mă ocup de bilete.');
    await sleep(500);
    const twoDark = (await look()).captions.filter((c) => c.mic);
    await choose('.stage-toolbar [data-set-theme="simple-light"]');
    await settled();
    const twoLight = (await look()).captions.filter((c) => c.mic);
    const plain = oneMic.captions;
    t.check('UI-THEME-06', 'projector, one mic: captions in the plain text colour, older ones dimmed; two mics: speaker colours, the dark set in SENS dark and the light set in Simple light',
      plain.length === 2 && plain.every((c) => !c.mic) && plain[1].color === 'rgb(245, 241, 232)' && plain[0].older && plain[0].color === 'rgba(245, 241, 232, 0.66)'
        && twoDark.map((c) => `${c.mic}:${c.color}`).join() === '1:rgb(147, 197, 253),2:rgb(253, 186, 116)'
        && twoLight.map((c) => `${c.mic}:${c.color}`).join() === '1:rgb(29, 78, 216),2:rgb(180, 83, 9)',
      `one mic ${plain.map((c) => c.color).join(' ')}; two mics, SENS dark ${twoDark.map((c) => `${c.mic}:${c.color}`).join(' ')}, Simple light ${twoLight.map((c) => `${c.mic}:${c.color}`).join(' ')}`);

    await choose('.stage-toolbar [data-set-theme="sens-light"]');
    const fromToolbar = await look();
    const cycle: string[] = [];
    for (let i = 0; i < 4; i++) {
      await press('t');
      cycle.push((await look()).theme);
    }
    t.check('UI-THEME-04', 'projector: a toolbar swatch sets the theme (the SENS band below the captions, the toolbar in the theme\'s colours); T goes through the four and back',
      fromToolbar.theme === 'sens-light' && fromToolbar.band === 'flex' && Math.abs(fromToolbar.bandShare - 0.14) < 0.01 && fromToolbar.corner === 'none'
        && fromToolbar.toolbar === 'rgba(250, 247, 240, 0.95)' && fromToolbar.stage === 'rgb(250, 247, 240)' && cycle.join() === 'simple-dark,simple-light,sens-dark,sens-light' && !fromToolbar.coloursButton,
      `toolbar: ${fromToolbar.theme}, band ${fromToolbar.band} ${(fromToolbar.bandShare * 100).toFixed(1)} %, toolbar ${fromToolbar.toolbar}; T: ${cycle.join(' → ')}`);
    for (const id of ['simple-dark', 'simple-light', 'sens-dark', 'sens-light']) {
      await choose(`.stage-toolbar [data-set-theme="${id}"]`);
      await settled();
      await shot(`theme-${id}-projector`, tw);
    }
    await press('Escape');
    await sleep(300);
    for (const id of ['simple-dark', 'simple-light', 'sens-dark', 'sens-light']) {
      await choose(`.bar [data-set-theme="${id}"]`);
      await settled();
      await shot(`theme-${id}`, tw);
    }

    // Settings: the Theme tiles first, no Colours menu; the arrow keys move the choice.
    await js(`document.getElementById('openSettings').click()`, tw);
    await sleep(300);
    await choose('.tile[data-set-theme="simple-light"]');
    const fromTile = await look();
    await js(`document.querySelector('.tile[data-set-theme="simple-light"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`, tw);
    const byArrow = await look();
    const focused = await js(`document.activeElement?.dataset.setTheme ?? null`, tw);
    t.check('UI-THEME-03', 'Settings: a Theme section first, with four tiles; a tile sets the theme; → moves to the next one; the projector\'s Colours menu is gone',
      fromTile.firstSection === 'Theme' && fromTile.theme === 'simple-light' && byArrow.theme === 'sens-dark' && focused === 'sens-dark' && !fromTile.coloursMenu,
      `first section ${fromTile.firstSection}; tile ${fromTile.theme}; → ${byArrow.theme} (focus on ${focused}); Colours menu ${fromTile.coloursMenu ? 'still there' : 'gone'}`);
    await choose('.tile[data-set-theme="sens-light"]');
    await sleep(200);
    await shot('theme-settings', tw);
    await js(`document.getElementById('settingsClose').click()`, tw);

    // The caption window follows the main window and the other way round; the waiting screen and the band.
    await js(`document.getElementById('clear').click()`, tw); // no lines: the caption window shows its hint
    await choose('.bar [data-set-theme="sens-dark"]');
    await cw.loadURL(`${shelf.url}?display`);
    await sleep(600);
    const waitDark = await look(cw);
    await shot('theme-sens-dark-waiting', cw);
    await choose('.bar [data-set-theme="sens-light"]');
    const followedLight = await until(async () => (await look(cw)).theme === 'sens-light', 2000);
    const waitLight = await look(cw);
    await shot('theme-sens-light-waiting', cw);
    await choose('.stage-toolbar [data-set-theme="simple-dark"]', cw); // from the caption window's own toolbar
    const mainFollowed = await until(async () => (await look()).theme === 'simple-dark', 2000);
    const waitSimple = await look(cw);
    t.check('UI-THEME-07', 'waiting screen: the SENS logo above the hint, lime in SENS dark and deep green in SENS light, the band below and no corner light; Simple dark: no logo, no band, the corner light',
      waitDark.hint === 'Microphone is off' && waitDark.hintLogo === 'block' && waitDark.hintLogoColor === 'rgb(145, 255, 0)' && waitDark.band === 'flex' && waitDark.corner === 'none' && waitDark.stage === 'rgb(0, 0, 0)'
        && waitLight.hintLogoColor === 'rgb(12, 81, 24)' && waitLight.stage === 'rgb(250, 247, 240)'
        && waitSimple.hintLogo === 'none' && waitSimple.band === 'none' && waitSimple.corner === 'block',
      `SENS dark: logo ${waitDark.hintLogo} ${waitDark.hintLogoColor}, band ${waitDark.band}; SENS light: logo ${waitLight.hintLogoColor}; Simple dark: logo ${waitSimple.hintLogo}, band ${waitSimple.band}, corner ${waitSimple.corner}`);

    // Remembered: a reload keeps the choice, whatever the system does now; the projector's old colour setting is ignored.
    await js(`localStorage.setItem('stage', JSON.stringify({ size: 5, lines: 2, theme: 'contrast' }))`, tw);
    nativeTheme.themeSource = 'light';
    await tw.loadURL(shelf.url);
    await waitFor((x) => x.status === 'ready', 10000, tw);
    const reloaded = await look();
    await js(`document.getElementById('projector').click()`, tw);
    await sleep(300);
    await press('+');
    const prefs = await js(`({ saved: JSON.parse(localStorage.getItem('stage')), lines: document.querySelector('[data-action="lines"]').textContent })`, tw);
    await press('Escape');
    t.check('UI-THEME-05', 'one theme everywhere: the caption window follows a switch in the main window, the main window one in the caption window, each window named in its own ground (the caption window the projector\'s); a reload keeps the choice on a light system; an old stage.theme is ignored and dropped',
      followedLight && mainFollowed && waitLight.meta === '#FAF7F0' && waitDark.meta === '#000000' && reloaded.theme === 'simple-dark' && reloaded.page === 'rgb(20, 20, 18)'
        && reloaded.stageTheme === null && prefs.lines === '2 lines' && prefs.saved.size === 5.5 && !('theme' in prefs.saved),
      `caption window followed: ${followedLight}, main followed: ${mainFollowed}; after a reload on a light system ${reloaded.theme}; stage prefs ${JSON.stringify(prefs.saved)}`);

    // Room for a speaker's name before a caption (#78): a caption with a name shows it; one without shows none.
    // The main window says goodbye, so nothing overwrites the caption below. about:blank is no secure context: the
    // preload leaves it alone (UI-LOAD-02 failed on its error there, twice).
    await tw.loadURL('about:blank');
    await sleep(300);
    await js(`new BroadcastChannel('transcriber-captions').postMessage({ type: 'snapshot', finals: [{ key: 1, text: 'Bună ziua tuturor.', mic: 0, who: 'Georgel' }, { key: 2, text: 'Mulțumesc.', mic: 1 }], partials: [], recording: true, speaking: false })`, cw);
    await sleep(400);
    const named = (await look(cw)).captions;
    t.check('UI-THEME-09', 'a caption with a speaker\'s name shows the name before the sentence; one without shows none',
      named.length === 2 && named[0].who === 'Georgel' && named[0].before === '"Georgel"' && named[1].who === null && named[1].before === 'none', JSON.stringify(named.map((c) => [c.who, c.before])));
    await js('document.getAnimations().forEach((a) => a.finish())', cw); // a hidden window runs no animations: end the slide-in
    cw.webContents.invalidate(); // and paints lazily: without this the picture can be one state behind
    await sleep(300);
    await shot('theme-speaker-name', cw);

    const narrow = newWindow(390, 844);
    await openShelf(narrow);
    await choose('.bar [data-set-theme="sens-light"]', narrow);
    await sleep(300);
    const narrowWidth = await js('[document.documentElement.scrollWidth, window.innerWidth]', narrow);
    t.check('UI-LOOK-02', 'phone width in SENS light: the green header wraps, nothing scrolls sideways', narrowWidth[0] <= narrowWidth[1], `${narrowWidth[0]} px page in ${narrowWidth[1]} px`);
    await shot('theme-phone', narrow);

    // One design in four sets of colours (the redesign of 2026-12-19): the Simple themes have the shapes and type the
    // SENS themes have, in their own colours, and nothing of the brand.
    await openShelf();
    const design = (id) => js(`(async () => {
      document.querySelector('.bar [data-set-theme="${id}"]').click();
      await document.fonts.ready;
      const css = (sel, ...props) => { const c = getComputedStyle(document.querySelector(sel)); return props.map((p) => c[p]).join(' '); };
      const mark = getComputedStyle(document.querySelector('#micsTitle'), '::before');
      return {
        // What does not depend on the colours: the faces, the capitals, the corners and the widths of the lines.
        shape: [
          css('#toggle', 'fontFamily', 'fontSize', 'textTransform', 'letterSpacing', 'borderTopLeftRadius', 'borderTopWidth'),
          css('#projector', 'fontFamily', 'fontSize', 'textTransform', 'borderTopLeftRadius', 'borderTopWidth'),
          css('#model', 'fontFamily', 'borderTopLeftRadius', 'borderTopWidth'),
          css('#micsTitle', 'fontFamily', 'fontSize', 'textTransform', 'letterSpacing'),
          css('h1', 'fontFamily', 'fontSize', 'textTransform'),
          css('.bar', 'borderBottomWidth', 'minHeight'),
          css('#lang', 'fontFamily', 'borderTopLeftRadius'),
          css('.status .dot', 'borderTopLeftRadius'),
          css('#transcript', 'fontFamily', 'borderTopLeftRadius'),
          css('.bar .sw', 'borderTopLeftRadius'),
          mark.width + ' ' + mark.height,
        ].join(' ; '),
        page: css('body', 'backgroundColor'), header: css('.bar', 'backgroundColor'), rule: css('.bar', 'borderBottomColor'), chip: css('#lang', 'backgroundColor'),
        start: css('#toggle', 'backgroundColor'), ghost: css('#projector', 'backgroundColor'), outline: css('#projector', 'borderTopColor'), text: css('body', 'color'),
        mark: mark.backgroundColor, logo: css('.bar .logo', 'display'), separator: css('.logo-sep', 'display'),
      };
    })()`, tw);
    const looks = { dark: await design('simple-dark'), light: await design('simple-light'), sens: await design('sens-dark') };
    const ORANGE = 'rgb(249, 115, 22)';
    t.check('UI-THEME-11', 'the Simple themes have the SENS themes\' shapes and type (square buttons in Oswald capitals with 1.5 px outlines, mono section labels with a square mark, a header band with a 4 px rule) in their own colours: an orange rule, chip and Start on neutral greys, no logo',
      looks.dark.shape === looks.sens.shape && looks.light.shape === looks.sens.shape && /^Oswald[^;]* 18px uppercase 2\.88px 0px \d/.test(looks.sens.shape) // Start: 18 px, its letters 0.16 em apart; the outline's 1.5 px is drawn in whole device pixels: compared between the themes only
        && looks.dark.page === 'rgb(20, 20, 18)' && looks.dark.header === 'rgb(29, 28, 26)' && looks.light.page === 'rgb(246, 245, 242)' && looks.light.header === 'rgb(28, 27, 25)'
        && [looks.dark, looks.light].every((x) => x.rule === ORANGE && x.chip === ORANGE && x.logo === 'none' && x.separator === 'none' && x.ghost === 'rgba(0, 0, 0, 0)' && x.outline === x.text)
        && looks.dark.start === ORANGE && looks.dark.mark === ORANGE && looks.light.start === 'rgb(194, 65, 12)' && looks.light.mark === 'rgb(194, 65, 12)'
        && looks.sens.header === 'rgb(12, 81, 24)' && looks.sens.rule === 'rgb(145, 255, 0)' && looks.sens.logo === 'block',
      `shape, Simple dark: ${looks.dark.shape}${looks.dark.shape === looks.sens.shape && looks.light.shape === looks.sens.shape ? ' (the same in Simple light and SENS dark)' : `; Simple light: ${looks.light.shape}; SENS dark: ${looks.sens.shape}`}; `
        + `Simple dark: header ${looks.dark.header}, rule ${looks.dark.rule}, Start ${looks.dark.start}, logo ${looks.dark.logo}; Simple light: header ${looks.light.header}, rule ${looks.light.rule}, Start ${looks.light.start}, logo ${looks.light.logo}`);

    // Every button has one place (the layout of 2026-12-19): a mic more, Start, a mute, a warning move none of them, and
    // a mic's meter, state and Mute keep their columns whatever the state says.
    await choose('.bar [data-set-theme="simple-dark"]');
    const places = (w = tw) => js(`(() => {
      const box = (el) => { const r = el.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map((x) => Math.round(x * 10) / 10); };
      const fields = [...document.querySelectorAll('#mics .field')], levels = [...document.querySelectorAll('#levels .level')];
      const side = document.querySelector('.side').getBoundingClientRect(), work = document.querySelector('.work').getBoundingClientRect();
      return {
        buttons: ['toggle', 'projector', 'openSettings', 'copy', 'download', 'clear'].map((id) => id + ' ' + box(document.getElementById(id)).join(',')).join(' '),
        toggle: document.getElementById('toggleText').textContent,
        // per mic: its menu, then its meter, state and Mute: [left, top, width, height] each
        rows: fields.map((f, i) => ({ menu: box(f.querySelector('select')), meter: levels[i] && box(levels[i].querySelector('.meter')), state: levels[i] && box(levels[i].querySelector('.speaking')), mute: levels[i] && box(levels[i].querySelector('.mute')) })),
        says: levels.map((l) => l.querySelector('.speaking').textContent + '/' + l.querySelector('.mute').textContent),
        beside: side.right <= work.left && Math.abs(side.top - work.top) < 1, above: side.bottom <= work.top,
        transcript: box(document.getElementById('transcript')), foot: box(document.querySelector('.foot')),
        page: [document.documentElement.scrollWidth, document.documentElement.scrollHeight, innerWidth, innerHeight], error: !document.getElementById('error').hidden,
      };
    })()`, w);
    const oneMicPlaces = await places();
    await js(`(() => { const s = document.querySelectorAll('#mics select')[1]; s.value = 'mic-b'; s.dispatchEvent(new Event('change')); })()`, tw);
    await sleep(300);
    const twoMicPlaces = await places();
    await js(`document.getElementById('toggle').click()`, tw);
    await until(async () => (await places()).toggle === 'Stop', 5000);
    shelf.send({ type: 'vad', mic: 0, speaking: true, id: 90 }); // Mic 1 says "speech", Mic 2 "listening"
    await sleep(300);
    const recordingPlaces = await places();
    await js(`document.querySelectorAll('#levels .level')[1].querySelector('.mute').click()`, tw);
    shelf.send({ type: 'error', message: 'Mic 2 (AirPods) is not connected; it joins again as soon as it is back.' });
    await sleep(300);
    const mutedPlaces = await places();
    await shot('layout-two-mics', tw);
    await js(`document.getElementById('toggle').click()`, tw);
    const steps = [oneMicPlaces, twoMicPlaces, recordingPlaces, mutedPlaces];
    const columns = (x) => x.rows.filter((r) => r.meter).map((r) => ['menu', 'meter', 'state', 'mute'].map((k) => `${r[k][0]}+${r[k][2]}`).join(' '));
    const sameColumns = steps.every((x) => new Set(columns(x)).size === 1) && new Set(steps.slice(1).map((x) => columns(x)[0])).size === 1;
    t.check('UI-LOOK-03', 'every button keeps its place: Start, Projector, Settings, Copy, Download and Clear are where they were after a second mic is chosen, after Start (now Stop), after a mute and with a warning shown; each mic has a row, and its menu, meter, state and Mute keep the same left edge and width in every row and state',
      new Set(steps.map((x) => x.buttons)).size === 1 && sameColumns && oneMicPlaces.rows.filter((r) => r.meter).length === 1 && twoMicPlaces.rows.filter((r) => r.meter).length === 2
        && twoMicPlaces.rows[1].menu[1] > twoMicPlaces.rows[0].menu[1] && recordingPlaces.toggle === 'Stop' && recordingPlaces.says.join() === 'speech/Mute,listening/Mute'
        && mutedPlaces.says.join() === 'speech/Mute,muted/Unmute' && mutedPlaces.error && !recordingPlaces.error,
      `buttons ${new Set(steps.map((x) => x.buttons)).size === 1 ? `unmoved in ${steps.length} states (${oneMicPlaces.buttons})` : steps.map((x) => x.buttons).join(' → ')}; `
        + `columns (left+width of menu, meter, state, Mute) ${sameColumns ? columns(twoMicPlaces)[0] : steps.map((x) => columns(x).join(' / ')).join(' → ')}; states ${recordingPlaces.says.join(' ')} → ${mutedPlaces.says.join(' ')}`);

    // A wide window: the controls in a column beside the transcript, which takes the rest of the window's height. A
    // narrow one: the controls above it, a mic on one line.
    const wide = twoMicPlaces;
    const midWindow = newWindow(800, 800);
    await openShelf(midWindow);
    await js(`(() => { const s = document.querySelectorAll('#mics select')[1]; s.value = 'mic-b'; s.dispatchEvent(new Event('change')); })()`, midWindow);
    await sleep(300);
    const stacked = await places(midWindow);
    await shot('layout-narrow', midWindow);
    midWindow.destroy();
    const onPhone = await places(narrow);
    const oneLine = (r) => Math.abs((r.menu[1] + r.menu[3] / 2) - (r.mute[1] + r.mute[3] / 2)) < 2; // the menu and Mute on one line
    t.check('UI-LOOK-04', 'a wide window (1100 px): the controls are a column beside the transcript, the page does not scroll and the transcript reaches down to its footer at the window\'s bottom; 800 px: the controls above the transcript, each mic on one line; phone width: above it, a mic\'s meter under its menu, nothing scrolls sideways',
      wide.beside && wide.page[1] <= wide.page[3] && wide.page[0] <= wide.page[2] && wide.foot[1] + wide.foot[3] > wide.page[3] - 40 && wide.transcript[3] > wide.page[3] * 0.6 && !oneLine(wide.rows[0])
        && stacked.above && stacked.rows.filter((r) => r.meter).every(oneLine) && stacked.page[0] <= stacked.page[2]
        && onPhone.above && !oneLine(onPhone.rows[0]) && onPhone.rows[0].meter[1] > onPhone.rows[0].menu[1] && onPhone.page[0] <= onPhone.page[2],
      `1100 px: ${wide.beside ? 'beside' : 'not beside'}, page ${wide.page[1]} px in ${wide.page[3]} px, transcript ${wide.transcript[3]} px high; 800 px: ${stacked.above ? 'above' : 'not above'}, mic rows on one line: ${stacked.rows.filter((r) => r.meter).map(oneLine).join()}; `
        + `phone: ${onPhone.above ? 'above' : 'not above'}, ${onPhone.page[0]} px page in ${onPhone.page[2]} px`);

    // The full design (2026-12-19). Each mic has a tile with its number in its colour, which its meter has too; the
    // slot after the last mic offers "Add a microphone"; four mics is the most (the stand-in's limit is the server's
    // default). The page's fake devices get a fourth mic for it.
    await openShelf();
    await choose('.bar [data-set-theme="simple-dark"]');
    await js(`(() => { const f = window.__fake; f.devices.push({ deviceId: 'mic-d', label: 'Desk Microphone', groupId: 'g-d', audio: 'a' }); f.present.push('mic-d'); navigator.mediaDevices.dispatchEvent(new Event('devicechange')); })()`, tw);
    await sleep(400);
    const micRows = () => js(`[...document.querySelectorAll('#mics .field')].map((f, i) => {
      const tile = f.querySelector('.mic-tile'), menu = f.querySelector('select'), level = document.querySelectorAll('#levels .level')[i];
      return { tile: tile.textContent, colour: getComputedStyle(tile).backgroundColor, number: getComputedStyle(tile).color, free: f.classList.contains('free'), text: menu.selectedOptions[0].text, name: f.querySelector('span').textContent,
        outline: getComputedStyle(menu).borderTopStyle, meter: level ? getComputedStyle(level.querySelector('.meter-fill')).backgroundColor : null };
    })`, tw);
    const chooseMic = async (slot, id) => {
      await js(`(() => { const s = document.querySelectorAll('#mics select')[${slot}]; s.value = '${id}'; s.dispatchEvent(new Event('change')); })()`, tw);
      await sleep(300);
    };
    const alone = await micRows();
    await chooseMic(1, 'mic-b');
    await chooseMic(2, 'mic-c');
    const threeRows = await micRows();
    await chooseMic(3, 'mic-d');
    const fourRows = await micRows();
    await shot('layout-four-mics', tw);
    await chooseMic(1, 'none'); // Mic 2 taken out: the two after it move up, and the slot is back
    const backToThree = await micRows();
    const MIC_COLOURS = ['rgb(96, 165, 250)', 'rgb(251, 146, 60)', 'rgb(52, 211, 153)', 'rgb(192, 132, 252)']; // blue, orange, green, purple
    const tiles = (rows) => rows.map((r) => `${r.tile} ${r.text}`).join(' | ');
    const slot = (r) => r.free && r.tile === '+' && r.text === 'Add a microphone' && r.outline === 'dashed' && r.meter === null;
    const used = (rows, n) => rows.slice(0, n).every((r, i) => !r.free && r.tile === String(i + 1) && r.colour === MIC_COLOURS[i] && r.meter === MIC_COLOURS[i] && r.number === 'rgb(20, 20, 18)' && r.outline === 'solid' && r.name === `Mic ${i + 1}`);
    t.check('UI-LOOK-05', 'each mic has a tile with its number in its colour (1 blue, 2 orange, 3 green, 4 purple), the colour of its meter; after the last mic a hollow slot offers "Add a microphone"; with four mics there is no slot, so four is the most; a mic taken out brings the slot back',
      alone.length === 2 && used(alone, 1) && slot(alone[1]) && threeRows.length === 4 && used(threeRows, 3) && slot(threeRows[3])
        && fourRows.length === 4 && used(fourRows, 4) && fourRows[3].text === 'Desk Microphone' && backToThree.length === 4 && used(backToThree, 3) && slot(backToThree[3]) && backToThree[1].text === 'USB Microphone',
      `one mic: ${tiles(alone)}; three: ${tiles(threeRows)}; four: ${tiles(fourRows)} in ${fourRows.map((r) => r.colour).join(' ')}; one taken out: ${tiles(backToThree)}`);

    // Stop shows for how long it has recorded, at its edge; the word in it stays "Stop".
    const clock = () => js(`(() => { const b = document.getElementById('toggle'); return { attr: b.dataset.clock ?? null, shown: getComputedStyle(b, '::after').content, word: document.getElementById('toggleText').textContent }; })()`, tw);
    const clockBefore = await clock();
    await js(`document.getElementById('toggle').click()`, tw);
    await until(async () => (await clock()).word === 'Stop', 5000);
    const clockAtStart = await clock();
    await sleep(2300);
    const clockLater = await clock();
    // The window made low: the controls' column scrolls by itself under Start, Projector and Settings, which stay where
    // they are; the page itself does not scroll, and the transcript still ends at the window's bottom.
    tw.setContentSize(1100, 620);
    await sleep(400);
    const lowTop = await places();
    const lowColumn = await js(`(() => { const side = document.querySelector('.side'); const before = side.scrollTop; side.scrollTop = 1e5; return [before, side.scrollTop, side.scrollHeight, side.clientHeight]; })()`, tw);
    await sleep(200);
    const lowScrolled = await places();
    const lowOptions = await js(`document.getElementById('speaker').getBoundingClientRect().bottom <= innerHeight`, tw);
    await shot('layout-low-window', tw);
    await js(`document.querySelector('.side').scrollTop = 0`, tw);
    tw.setContentSize(1100, 800);
    await sleep(400);
    await js(`document.getElementById('toggle').click()`, tw);
    await until(async () => (await clock()).word === 'Start', 5000);
    const clockAfter = await clock();
    t.check('UI-LOOK-06', 'while it records, Stop shows the recording\'s clock at its edge (mm:ss, counting), and its word stays "Stop"; no clock before Start nor after Stop',
      clockBefore.attr === null && clockBefore.shown === 'none' && /^00:0[01]$/.test(clockAtStart.attr ?? '') && clockAtStart.shown.includes(clockAtStart.attr) && clockAtStart.word === 'Stop'
        && /^00:0[2-5]$/.test(clockLater.attr ?? '') && clockLater.word === 'Stop' && clockAfter.attr === null && clockAfter.shown === 'none',
      `before ${clockBefore.attr}; at Start ${clockAtStart.attr} (drawn ${clockAtStart.shown}), 2.3 s later ${clockLater.attr}; after Stop ${clockAfter.attr}`);
    t.check('UI-LOOK-07', 'a low window (1100 × 620) with three mics: the controls\' column scrolls by itself, Start, Projector and Settings stay where they are over it, the page does not scroll and the transcript still ends at the window\'s bottom',
      lowColumn[2] > lowColumn[3] && lowColumn[0] === 0 && lowColumn[1] > 0 && lowTop.buttons === lowScrolled.buttons && lowOptions
        && lowScrolled.page[1] <= lowScrolled.page[3] && lowScrolled.foot[1] + lowScrolled.foot[3] > lowScrolled.page[3] - 2,
      `the column is ${lowColumn[2]} px in ${lowColumn[3]} px and scrolled ${lowColumn[1]} px; buttons ${lowTop.buttons === lowScrolled.buttons ? 'unmoved' : `${lowTop.buttons} → ${lowScrolled.buttons}`}; page ${lowScrolled.page[1]} px in ${lowScrolled.page[3]} px`);

    // Settings from the main window: a sheet over the transcript, so the mics and their meters stay in view. Over the
    // projector, and in a window too narrow for two columns, a panel at the right.
    const sheet = (w = tw) => js(`(() => {
      const box = (el) => { const r = el.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom].map(Math.round); };
      const d = document.getElementById('settings');
      return { open: !d.hidden, position: getComputedStyle(d).position, box: box(d), work: box(document.querySelector('.work')), side: box(document.querySelector('.side')), bar: box(document.querySelector('.bar')),
        start: box(document.getElementById('toggle')), mute: box(document.querySelector('#levels .mute')), window: [document.documentElement.clientWidth, innerHeight], focus: document.activeElement?.id ?? '',
        columns: getComputedStyle(d).gridTemplateColumns.split(' ').length, page: [document.documentElement.scrollWidth, document.documentElement.scrollHeight] };
    })()`, w);
    const sheetClosed = await sheet();
    await js(`document.getElementById('openSettings').click()`, tw);
    await sleep(300);
    const sheetOpen = await sheet();
    await shot('settings-sheet', tw);
    tw.setContentSize(1400, 800);
    await sleep(400);
    const sheetWide = await sheet();
    await shot('settings-sheet-wide', tw);
    tw.setContentSize(1100, 800);
    await sleep(400);
    await js(`document.getElementById('projector').click()`, tw);
    await sleep(400);
    const overProjector = await sheet();
    await js(`document.querySelector('.stage-toolbar [data-action="close"]').click()`, tw);
    await sleep(300);
    const sheetAgain = await sheet();
    await js(`document.getElementById('settingsClose').click()`, tw);
    const narrowSheet = newWindow(800, 800);
    await openShelf(narrowSheet);
    await js(`document.getElementById('openSettings').click()`, narrowSheet);
    await sleep(300);
    const inNarrow = await sheet(narrowSheet);
    narrowSheet.destroy();
    const overTranscript = (x) => x.open && x.position === 'relative' && Math.abs(x.box[0] - x.work[0]) <= 1 && x.box[1] === x.bar[3] && x.box[2] === x.window[0] && x.box[3] === x.window[1] && x.side[2] <= x.box[0];
    const panel = (x) => x.open && x.position === 'fixed' && x.box[2] === x.window[0] && x.box[1] === 0 && x.box[2] - x.box[0] <= 440 && x.columns === 1;
    const sheetWrong = Object.entries({
      'closed at first': !sheetClosed.open, 'a sheet over the transcript at 1100 px': overTranscript(sheetOpen), 'one column at 1100 px': sheetOpen.columns === 1, 'Close focused': sheetOpen.focus === 'settingsClose',
      'Start unmoved': String(sheetOpen.start) === String(sheetClosed.start), 'Mute unmoved': String(sheetOpen.mute) === String(sheetClosed.mute),
      'the page does not scroll': sheetOpen.page[0] <= sheetOpen.window[0] && sheetOpen.page[1] <= sheetOpen.window[1], 'a sheet at 1400 px': overTranscript(sheetWide), 'three columns at 1400 px': sheetWide.columns === 3,
      'a panel over the projector': panel(overProjector), 'a sheet again after the projector': overTranscript(sheetAgain), 'a panel at 800 px': panel(inNarrow),
    }).filter(([, right]) => !right).map(([what]) => what);
    t.check('UI-LOOK-08', 'Settings from the main window is a sheet over the transcript: from the transcript\'s left edge to the window\'s right, under the header, down to the window\'s bottom, with the controls\' column (Start, the mics, their meters) left in view and unmoved, and Close focused; one column at 1100 px, three at 1400 px; over the projector and in an 800 px window it is a panel of at most 440 px at the right',
      !sheetWrong.length,
      `${sheetWrong.length ? `wrong: ${sheetWrong.join(', ')}; ` : ''}1100 px: ${sheetOpen.position} ${sheetOpen.box.join(',')} (transcript from ${sheetOpen.work[0]}, header to ${sheetOpen.bar[3]}, window ${sheetOpen.window.join('×')}), ${sheetOpen.columns} column, focus ${sheetOpen.focus}; 1400 px: ${sheetWide.columns} columns; `
        + `over the projector: ${overProjector.position} ${overProjector.box.join(',')}, ${overProjector.columns} column; back: ${sheetAgain.position}; 800 px: ${inNarrow.position} ${inNarrow.box.join(',')} in ${inNarrow.window.join('×')}, ${inNarrow.columns} column`);

    // What the page sends while the mics change (found by the review of the four-mic page). Everything it sends is
    // recorded: each message, and of each chunk of audio its moment and how many mics it holds. Three mics are chosen
    // (System default, the USB mic, the desk mic), and nothing records.
    await js(`(() => {
      window.__out = [];
      const sockets = [];
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (d) {
        if (!sockets.includes(this)) sockets.push(this);
        window.__socket = this; // the connection in use, for a test to drop
        const from = { at: performance.now(), ws: sockets.indexOf(this) }; // ws: which connection, in order
        window.__out.push(typeof d === 'string' ? { ...from, msg: JSON.parse(d) } : { ...from, mics: new Uint32Array(d, 0, 1)[0] });
        return send.call(this, d);
      };
    })()`, tw);
    const sentOut = () => js('window.__out', tw);
    /** Choose mics in one moment: [slot, device id] pairs, all in the same task of the page. */
    const pickNow = (...list) => js(`(() => { for (const [slot, id] of ${JSON.stringify(list)}) { const s = document.querySelectorAll('#mics select')[slot]; s.value = id; s.dispatchEvent(new Event('change')); } })()`, tw);
    /** The audio sent in the next `ms`: chunks a second (one capture sends 10), and how many mics they hold. */
    const audioFor = async (ms) => {
      const from = await js('performance.now()', tw);
      await sleep(ms);
      const chunks = (await sentOut()).filter((x) => x.mics && x.at >= from && x.at < from + ms);
      return { perSec: chunks.length / (ms / 1000), mics: [...new Set(chunks.map((x) => x.mics))].sort().join() };
    };
    const button = () => js(`({ word: document.getElementById('toggleText').textContent, clock: document.getElementById('toggle').dataset.clock ?? null })`, tw);
    await js(`document.getElementById('toggle').click()`, tw);
    await until(async () => (await button()).word === 'Stop', 5000);
    await sleep(700);
    await pickNow([1, 'none']); // Mic 2 (the USB mic) out: the desk mic is Mic 2 now
    await sleep(700);
    await pickNow([2, 'mic-b']); // a device not used so far, in the free place
    await sleep(700);
    await pickNow([2, 'mic-c']); // and the USB mic again there
    await sleep(700);
    await pickNow([0, 'mic-a']); // Mic 1 is System default: the device behind it, chosen by its name
    await sleep(700);
    const byName = await js(`document.querySelectorAll('#mics select')[0].value`, tw);
    await pickNow([0, '']); // and System default again
    await sleep(700);
    const outbox = await sentOut();
    const lists = outbox.filter((x) => x.msg?.type === 'devices').map((x) => x.msg.mics);
    // Every chunk of audio holds as many mics as the list sent last before it: the list comes before its capture's audio.
    let listed = 0;
    let early = 0;
    for (const x of outbox) {
      if (x.msg?.type === 'devices') listed = x.msg.mics.length;
      else if (x.mics && x.mics !== listed) early++;
    }
    const [l1 = [], l2 = [], l3 = [], l4 = [], l5 = [], l6 = []] = lists;
    t.check('UI-MIC-06', 'the page tells the server which device each mic holds, before that capture\'s audio: a number per device; with Mic 2 of three taken out the third is Mic 2 with its number; a device not used before gets a number of its own; a device chosen again has the number it had; the device behind System default, chosen by its name, keeps System default\'s number',
      lists.length === 6 && l1.length === 3 && new Set(l1).size === 3 && String(l2) === String([l1[0], l1[2]]) && l3.length === 3 && String(l3.slice(0, 2)) === String(l2) && !l1.includes(l3[2])
        && String(l4) === String([l1[0], l1[2], l1[1]]) && byName === 'mic-a' && String(l5) === String(l4) && String(l6) === String(l4) && early === 0 && outbox.some((x) => x.mics),
      `lists ${lists.map((l) => `[${l.join(', ')}]`).join(' → ')} (the fifth with Mic 1 chosen as ${byName || 'System default'}); ${outbox.filter((x) => x.mics).length} chunks of audio, ${early} of them with another number of mics than the list before them`);

    // Opening the mics takes a moment, and another opening may begin meanwhile: only the newest one's capture may run.
    await pickNow([2, 'none']);
    await sleep(500);
    await pickNow([1, 'none']);
    await sleep(900); // one mic records
    await pickNow([1, 'mic-b'], [2, 'mic-c']); // two mics added in the same moment
    await sleep(1500);
    const afterTwo = await audioFor(1500);
    t.check('UI-CAP-01', 'two mics added in the same moment while recording: one capture goes on, of three mics, at the usual ten chunks a second (the first opening, overtaken, is closed)',
      afterTwo.mics === '3' && afterTwo.perSec > 5 && afterTwo.perSec < 14, `chunks of ${afterTwo.mics || 'no'} mics, ${afterTwo.perSec.toFixed(1)} a second`);
    await js(`(() => { const s = document.querySelectorAll('#mics select')[3]; s.value = 'mic-d'; s.dispatchEvent(new Event('change')); document.getElementById('toggle').click(); })()`, tw); // a fourth mic, and Stop at once
    await sleep(1500);
    const afterStop = await audioFor(1500);
    const stopped = await button();
    t.check('UI-CAP-02', 'a mic chosen and Stop pressed in the same moment: no audio is sent after Stop (the mics that were still opening are closed), and the button says Start',
      afterStop.perSec === 0 && stopped.word === 'Start' && stopped.clock === null, `${afterStop.perSec.toFixed(1)} chunks a second after Stop; the button: ${stopped.word}${stopped.clock ? ` ${stopped.clock}` : ''}`);
    await js(`(() => { const b = document.getElementById('toggle'); b.click(); b.click(); })()`, tw); // Start, twice
    await until(async () => (await button()).word === 'Stop', 5000);
    await sleep(1500);
    const afterTwice = await audioFor(1500);
    await js(`document.getElementById('toggle').click()`, tw);
    await sleep(1300); // longer than the clock's second
    const idle = await button();
    const afterTwiceStop = await audioFor(1500);
    t.check('UI-CAP-03', 'Start pressed twice in the same moment: one capture (four mics, ten chunks a second); after Stop no audio is sent and the button shows no clock',
      afterTwice.mics === '4' && afterTwice.perSec > 5 && afterTwice.perSec < 14 && afterTwiceStop.perSec === 0 && idle.word === 'Start' && idle.clock === null,
      `recording: chunks of ${afterTwice.mics || 'no'} mics, ${afterTwice.perSec.toFixed(1)} a second; after Stop: ${afterTwiceStop.perSec.toFixed(1)} a second, the button: ${idle.word}${idle.clock ? ` ${idle.clock}` : ''}`);

    // The cases the second review found. Each chunk must hold as many mics as the list sent last before it on its
    // connection; `since` leaves out what was sent before.
    const mismatched = (out, since = 0) => {
      const listedOn = new Map();
      let wrong = 0;
      out.slice(since).forEach((x) => {
        if (x.msg?.type === 'devices') listedOn.set(x.ws, x.msg.mics.length);
        else if (x.mics && x.mics !== listedOn.get(x.ws)) wrong++;
      });
      return wrong;
    };
    // A mic taken out while Start's mics are still opening (a Bluetooth mic takes a second; here every mic half a
    // second): the mics that record are the ones chosen now. The page did nothing, as nothing recorded yet, so Start
    // went on with the four mics it began with while the page showed three, under a list of three devices.
    await js(`(() => { const md = navigator.mediaDevices; window.__open = md.getUserMedia; md.getUserMedia = async (c) => { await new Promise((r) => setTimeout(r, 500)); return window.__open.call(md, c); }; })()`, tw);
    const nowThree = [l1[0], l3[2], l1[1]]; // System default, the device first used in UI-MIC-06, the USB mic: the first three chosen now
    const beforeSlow = (await sentOut()).length;
    await js(`document.getElementById('toggle').click()`, tw);
    await sleep(150);
    await pickNow([3, 'none']); // Mic 4 out, 0.15 s into the half second
    await until(async () => (await button()).word === 'Stop', 6000);
    await sleep(1200);
    const slowAudio = await audioFor(1200);
    const slowOut = (await sentOut()).slice(beforeSlow);
    const slowLists = slowOut.filter((x) => x.msg?.type === 'devices').map((x) => x.msg.mics);
    const slowChunks = [...new Set(slowOut.filter((x) => x.mics).map((x) => x.mics))].join();
    const slowButton = await button();
    await js(`(() => { navigator.mediaDevices.getUserMedia = window.__open; })()`, tw);
    t.check('UI-CAP-04', 'a mic taken out while Start\'s mics are still opening (each takes half a second): the three mics chosen now record, under a list of those three devices, at ten chunks a second; no chunk of four mics is sent',
      slowAudio.mics === '3' && slowAudio.perSec > 5 && slowAudio.perSec < 14 && slowChunks === '3' && slowLists.length >= 1 && String(slowLists.at(-1)) === String(nowThree)
        && mismatched(slowOut) === 0 && slowButton.word === 'Stop',
      `chunks of ${slowChunks || 'no'} mics, ${slowAudio.perSec.toFixed(1)} a second; lists ${slowLists.map((l) => `[${l.join(', ')}]`).join(' → ') || 'none'}; ${mismatched(slowOut)} chunks with another number of mics than their list; the button: ${slowButton.word}`);

    // The connection drops while three mics record, a fourth is added while the server is away, and the page
    // reconnects: the audio kept meanwhile is of two captures, and each must come after its own list. The page sent
    // the newest list alone, so the server took the three mics' kept audio under the list of four.
    const beforeDrop = (await sentOut()).length;
    await js(`window.__socket.close()`, tw);
    await sleep(500); // half a second of three mics is kept
    await pickNow([3, 'mic-d']); // a fourth mic while the server is away
    await until(async () => (await sentOut()).slice(beforeDrop).some((x) => x.msg?.type === 'options'), 6000); // connected again
    await sleep(900);
    const back = (await sentOut()).slice(beforeDrop);
    const next = back.find((x) => x.msg?.type === 'options')?.ws;
    const onNext = back.filter((x) => x.ws === next);
    const order: string[] = []; // the new connection's lists and audio in the order sent: "list 3", "3 mics" …, runs joined
    onNext.forEach((x) => {
      const word = x.msg?.type === 'devices' ? `list ${x.msg.mics.length}` : x.mics ? `${x.mics} mics` : '';
      if (word && order.at(-1) !== word) order.push(word);
    });
    const count = (n) => onNext.filter((x) => x.mics === n).length;
    const nextLists = onNext.filter((x) => x.msg?.type === 'devices').map((x) => x.msg.mics);
    t.check('UI-NET-02', 'the connection drops, a fourth mic is added while the server is away, the page reconnects: the audio kept is sent in order, the three mics\' after the list of their three devices and the four mics\' after the list of four, and the audio recorded from then on is of four mics',
      String(order) === 'list 3,3 mics,list 4,4 mics' && count(3) >= 3 && count(4) >= 5 && mismatched(onNext) === 0
        && String(nextLists[0]) === String(nowThree) && String(nextLists[1]?.slice(0, 3)) === String(nowThree) && new Set(nextLists[1]).size === 4,
      `sent on the new connection: ${order.join(', ') || 'no audio'} (${count(3)} chunks of three mics, ${count(4)} of four); lists ${nextLists.map((l) => `[${l.join(', ')}]`).join(' → ') || 'none'}; ${mismatched(onNext)} chunks with another number of mics than their list`);

    // The server stops answering but keeps its connection open (D6, #101): the stand-in sends no more heartbeats, as a
    // server whose computer sleeps or whose process hangs. The page must say so and keep its audio instead of sending
    // it into a connection nobody reads; Stop is pressed while it waits; when the server answers again, everything kept
    // goes on the same connection, in order, and then the flush (sent at once, it would end the speech before that audio).
    const serverNote = () => js(`({ state: document.getElementById('status').dataset.state, text: document.getElementById('statusText').textContent, start: document.getElementById('toggle').disabled })`, tw);
    const quietFrom = Date.now();
    const heardFrom = shelf.sequence.length;
    const outFrom = (await sentOut()).length;
    shelf.quiet(true);
    await until(async () => /not answering/.test((await serverNote()).text), 17000);
    const noticed = (Date.now() - quietFrom) / 1000;
    const notice = await serverNote();
    const noticeAt = await js('performance.now()', tw);
    await sleep(1500); // a second and a half recorded while the server does not answer
    await js(`document.getElementById('toggle').click()`, tw); // Stop
    const stoppedAt = Date.now();
    await sleep(300);
    const waiting = await serverNote();
    const quietOut = (await sentOut()).slice(outFrom);
    const sentWhileQuiet = quietOut.filter((x) => x.at > noticeAt + 150).length; // a chunk in flight at the notice is fine
    shelf.quiet(false);
    shelf.send({ type: 'heartbeat' }); // it answers again
    await sleep(800);
    const answeredNow = await serverNote();
    const heard = shelf.sequence.slice(heardFrom);
    const chunks = heard.filter((x) => x === 'audio').length;
    const expected = Math.round((stoppedAt - quietFrom) / 100); // ten chunks a second, from the quiet to Stop
    const flushes = heard.flatMap((x, i) => (x === 'flush' ? [i] : []));
    const runs = (list: string[]) => { // "audio ×12, devices, audio ×20, flush"
      const out: [string, number][] = [];
      for (const x of list) {
        const last = out.at(-1);
        if (last?.[0] === x) last[1]++;
        else out.push([x, 1]);
      }
      return out.map(([x, n]) => (n > 1 ? `${x} ×${n}` : x)).join(', ');
    };
    t.check('UI-NET-03', 'the server stops answering but keeps the connection open (no heartbeat): within 15 s the page says "Server not answering; still recording…" and sends no audio; once the server answers, the audio kept is sent on the same connection, none lost, and the notice is gone',
      noticed <= 15 && notice.text === 'Server not answering; still recording…' && notice.state === 'error' && sentWhileQuiet === 0
        && chunks >= expected * 0.9 && chunks <= expected + 5 && answeredNow.state === 'ready' && !/not answering/.test(answeredNow.text) && (await sentOut()).slice(outFrom).every((x) => x.ws === quietOut[0]?.ws),
      `said so after ${noticed.toFixed(1)} s: ${notice.state}, ${JSON.stringify(notice.text)}; ${sentWhileQuiet} message(s) or chunk(s) sent after it; the server got ${chunks} chunks of the ${expected} recorded from the quiet to Stop; then ${answeredNow.state}, ${JSON.stringify(answeredNow.text)}`);
    t.check('UI-NET-04', 'Stop pressed while the server does not answer: Start waits (disabled, "Server not answering…"), and once the server answers the flush comes once, after the last of the audio kept',
      waiting.text === 'Server not answering…' && waiting.start && flushes.length === 1 && flushes[0] > heard.lastIndexOf('audio') && !quietOut.some((x) => x.msg?.type === 'flush' && x.at < noticeAt + 1800),
      `while waiting: ${JSON.stringify(waiting.text)}, Start ${waiting.start ? 'disabled' : 'enabled'}; what the server got after the quiet: ${runs(heard)}`);

    // A warning while Settings is open: the sheet covers the transcript and the warnings over it, so Settings shows them
    // too, in its head. A mic is unplugged while it records, then the server says it is behind.
    await js(`document.getElementById('toggle').click()`, tw);
    await until(async () => (await button()).word === 'Stop', 5000);
    await js(`document.getElementById('openSettings').click()`, tw);
    await sleep(300);
    await js(`(() => { const f = window.__fake; f.present = f.present.filter((x) => x !== 'mic-c'); const t = f.tracks['mic-c']; if (t && t.readyState === 'live') { t.stop(); t.dispatchEvent(new Event('ended')); } navigator.mediaDevices.dispatchEvent(new Event('devicechange')); })()`, tw);
    await until(() => js(`!document.getElementById('settingsError').hidden`, tw), 5000);
    shelf.send({ type: 'behind', seconds: 45 });
    await sleep(300);
    const warnings = () => js(`(() => {
      const seen = (id) => {
        const el = document.getElementById(id), r = el.getBoundingClientRect();
        const top = r.height ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
        return { text: el.hidden ? '' : el.textContent, inView: Boolean(top && (top === el || el.contains(top))) };
      };
      return { settingsError: seen('settingsError'), settingsBehind: seen('settingsBehind'), error: seen('error'), behind: seen('behind'), open: !document.getElementById('settings').hidden };
    })()`, tw);
    const warned = await warnings();
    await shot('settings-warning', tw);
    tw.setContentSize(1100, 620); // low enough for the sheet to scroll
    await sleep(400);
    const sheetScroll = await js(`(() => { const d = document.getElementById('settings'); d.scrollTop = 1e5; return [d.scrollTop, d.scrollHeight, d.clientHeight]; })()`, tw);
    await sleep(200);
    const warnedScrolled = await warnings();
    tw.setContentSize(1100, 800);
    await js(`document.getElementById('settingsClose').click()`, tw);
    await sleep(300);
    const warnedClosed = await warnings();
    const unplugged = (x) => x.text.includes('not connected');
    t.check('UI-LOOK-10', 'a warning while Settings covers the transcript (a mic unplugged, the model behind): Settings shows both in its head, in view, also with the sheet scrolled to its end; the ones over the transcript are covered meanwhile and in view again once Settings is closed',
      warned.open && unplugged(warned.settingsError) && warned.settingsError.inView && warned.settingsBehind.text.includes('45 s behind') && warned.settingsBehind.inView
        && unplugged(warned.error) && !warned.error.inView && !warned.behind.inView && sheetScroll[0] > 0 && warnedScrolled.settingsError.inView && warnedScrolled.settingsBehind.inView
        && !warnedClosed.open && unplugged(warnedClosed.error) && warnedClosed.error.inView && warnedClosed.behind.inView,
      `in Settings: "${warned.settingsError.text}" ${warned.settingsError.inView ? 'in view' : 'NOT in view'}, "${warned.settingsBehind.text}" ${warned.settingsBehind.inView ? 'in view' : 'NOT in view'}; over the transcript meanwhile: ${warned.error.inView ? 'in view' : 'covered'}; `
        + `the sheet scrolled ${sheetScroll[0]} px (${sheetScroll[1]} px in ${sheetScroll[2]} px): ${warnedScrolled.settingsError.inView && warnedScrolled.settingsBehind.inView ? 'still in view' : 'NOT in view'}; Settings closed: ${warnedClosed.error.inView && warnedClosed.behind.inView ? 'in view over the transcript' : 'NOT in view'}`);
    shelf.send({ type: 'behind', seconds: 0 });
    await js(`document.getElementById('toggle').click()`, tw);
    await until(async () => (await button()).word === 'Start', 5000);
    await js(`(() => { const f = window.__fake; if (!f.present.includes('mic-c')) f.present.push('mic-c'); navigator.mediaDevices.dispatchEvent(new Event('devicechange')); })()`, tw);
    await pickNow([1, 'none']); // three mics again, as the checks before left them
    await sleep(300);

    // Storage that takes no theme (full, or the site's data blocked): the choice still lasts until the page closes.
    nativeTheme.themeSource = 'dark';
    await openShelf();
    await js(`(() => {
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key === 'theme') throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        return set.call(this, key, value);
      };
    })()`, tw);
    await choose('.bar [data-set-theme="sens-dark"]');
    await js(`document.getElementById('projector').click()`, tw);
    await sleep(300);
    const unsaved = [(await look()).theme];
    for (let i = 0; i < 2; i++) {
      await press('t');
      unsaved.push((await look()).theme);
    }
    nativeTheme.themeSource = 'light';
    await until(() => js(`matchMedia('(prefers-color-scheme: light)').matches`, tw), 3000);
    for (let i = 0; i < 5; i++, await sleep(100)) await frame(tw); // the page has heard of the change by now (UI-THEME-01)
    const afterSystem = await look();
    await press('Escape');
    t.check('UI-THEME-10', 'storage that takes no theme (full, or the site\'s data blocked): the chosen theme lasts until the page closes; T goes on from it, and the system turning light does not replace it',
      unsaved.join() === 'sens-dark,sens-light,simple-dark' && afterSystem.light && afterSystem.theme === 'simple-dark' && afterSystem.stored === null,
      `${unsaved.join(' → ')}; system turned light: ${afterSystem.theme}; stored ${afterSystem.stored}`);
    for (const w of [narrow, cw, tw]) w.destroy();
    nativeTheme.themeSource = 'system';

    {
      // ---------- the recording's clock after hours ----------
      // A meeting can run for a day. The page's clock is moved ahead (performance.now, which showClock() reads), in a
      // window of its own so nothing else sees the jump: the clock then reads h:mm:ss, which is wider than mm:ss.
      const hw = newWindow(1100, 800);
      await openShelf(hw);
      const clockBox = () => js(`(() => {
        const b = document.getElementById('toggle'), r = b.getBoundingClientRect(), after = getComputedStyle(b, '::after');
        const range = document.createRange();
        range.selectNodeContents(document.getElementById('toggleText'));
        const word = range.getBoundingClientRect();
        const right = r.right - parseFloat(getComputedStyle(b).borderRightWidth) - parseFloat(after.right);
        return { clock: b.dataset.clock ?? null, drawn: after.content, clockLeft: right - parseFloat(after.width), clockRight: right, wordLeft: word.left, wordRight: word.right,
          button: [r.left, r.top, r.width, r.height].map(Math.round).join(), inside: [r.left, r.right], page: [document.documentElement.scrollWidth, innerWidth] };
      })()`, hw);
      const ahead = async (hours: number) => {
        await js(`(() => { window.__now ??= performance.now.bind(performance); performance.now = () => window.__now() + ${hours} * 3600e3; })()`, hw);
        await sleep(1300); // the clock is redrawn every second
        return clockBox();
      };
      await js(`document.getElementById('toggle').click()`, hw);
      await until(async () => (await clockBox()).clock !== null, 5000);
      const minutes = await clockBox();
      const after3 = await ahead(3);
      const after12 = await ahead(12);
      hw.setContentSize(390, 844);
      await sleep(500);
      const phoneMinutes = await ahead(0);
      const phone12 = await ahead(12);
      await js(`document.getElementById('toggle').click()`, hw);
      hw.destroy();
      // Clear of the word by 6 px or more, and inside the button.
      const clear = (x) => x.clockLeft >= x.wordRight + 6 && x.clockRight <= x.inside[1] && x.clockLeft >= x.inside[0] && x.page[0] <= x.page[1];
      const words = (x) => `${x.clock} (word to ${Math.round(x.wordRight)} px, clock from ${Math.round(x.clockLeft)} px)`;
      t.check('UI-LOOK-09', 'the clock after hours reads h:mm:ss (3 hours, 12 hours), drawn in the Stop button clear of its word, at 1100 px and at phone width; the button and its word stay where they were with mm:ss',
        /^00:0\d$/.test(minutes.clock ?? '') && /^3:00:0\d$/.test(after3.clock ?? '') && /^12:00:0\d$/.test(after12.clock ?? '') && /^12:00:0\d$/.test(phone12.clock ?? '')
          && [minutes, after3, after12, phoneMinutes, phone12].every(clear) && [after3, after12].every((x) => x.button === minutes.button && Math.abs(x.wordLeft - minutes.wordLeft) < 1)
          && phone12.button === phoneMinutes.button && Math.abs(phone12.wordLeft - phoneMinutes.wordLeft) < 1 && after12.drawn.includes(after12.clock),
        `1100 px: ${[minutes, after3, after12].map(words).join(', ')}; button ${minutes.button} → ${after12.button}; phone: ${[phoneMinutes, phone12].map(words).join(', ')}; button ${phoneMinutes.button} → ${phone12.button}`);
    }

    {
      // ---------- four mics through the page, the most the app takes ----------
      // A real server (MAX_MICS unset: four) with the ElevenLabs stand-in as its model, so this needs no speech model:
      // which mic a line is on is the page's and the server's work, whatever writes the words (SCN-10 asks the same of
      // the real model). Each fake mic plays its channel of the four-mic room of the other suites (meeting.ts), in
      // real time: four people in turn, then the people on mics 3 and 4 at once, then mic 1 again.
      const room = fourMicRoom();
      const voices4 = scratch('ui-four-mics');
      scratchDirs.push(voices4);
      Room.render(room).forEach((x, i) => saveWav(path.join(voices4, `${'abcd'[i]}.wav`), x));
      const cloud = await fakeElevenLabs({ text: (c) => `rostirea${c.index} cuvântul${c.index} fraza${c.index}` });
      fakes.push(cloud);
      const fourServer = await serve({ model: 'elevenlabs-scribe-v2', env: { ELEVENLABS_API_KEY: 'test-key', ELEVENLABS_BASE_URL: cloud.url } });
      const fw = newWindow(1100, 900, voices4);
      await open(fourServer, fw);
      await js(`(() => { const f = window.__fake; f.devices.push({ deviceId: 'mic-d', label: 'Desk Microphone', groupId: 'g-d', audio: 'd' }); f.present.push('mic-d'); navigator.mediaDevices.dispatchEvent(new Event('devicechange')); })()`, fw);
      await sleep(400);
      for (const [slot, id] of [[1, 'mic-b'], [2, 'mic-c'], [3, 'mic-d']] as const) {
        await js(`(() => { const s = document.querySelectorAll('#mics select')[${slot}]; s.value = '${id}'; s.dispatchEvent(new Event('change')); })()`, fw);
        await sleep(300);
      }
      await js(`(() => { const c = document.getElementById('saveAudio'); c.checked = true; c.dispatchEvent(new Event('change')); })()`, fw);
      const chosen = await state(fw);
      await js(`document.getElementById('toggle').click()`, fw);
      const recordedFrom = Date.now();
      let fs4 = await waitFor((x) => finals(x).length >= FOUR_MIC_ROOM.lines, (room.length + 20) * 1000, fw);
      while (Date.now() - recordedFrom < (room.length + 1) * 1000) await sleep(200); // the room's last second of quiet
      const during = await state(fw);
      await js(`document.getElementById('toggle').click()`, fw);
      await sleep(1500);
      fs4 = await state(fw);
      await shot('four-mics-recorded', fw);
      const colours = await js(`[...document.querySelectorAll('#transcript .line:not(.partial)')].map((l) => getComputedStyle(l.querySelector('.who')).color)`, fw);
      const tileColours = await js(`[...document.querySelectorAll('#mics .mic-tile')].map((x) => getComputedStyle(x).backgroundColor)`, fw);
      // The same lines as captions: each in its mic's caption colour (the projector has its own four, per theme).
      await js(`document.getElementById('projector').click()`, fw);
      await sleep(600);
      const captions = await js(`(() => {
        const probe = document.createElement('span');
        document.getElementById('stage').append(probe);
        const token = [1, 2, 3, 4].map((n) => { probe.style.color = 'var(--stage-mic-' + n + ')'; return getComputedStyle(probe).color; });
        probe.remove();
        return { token, lines: [...document.querySelectorAll('#stage .stage-line')].filter((l) => l.textContent.trim()).map((l) => ({ mic: l.dataset.mic ?? '?', colour: getComputedStyle(l).color })) };
      })()`, fw);
      await shot('four-mics-projector', fw);
      fw.destroy();
      const said = finals(fs4);
      const order = said.map((l) => l.who.replace('Mic ', '')).join('');
      const files4 = fs.readdirSync(fourServer.transcripts).sort();
      const wavs4 = files4.filter((f) => f.endsWith('.wav'));
      const wavSec4 = wavs4.map((f) => (fs.statSync(path.join(fourServer.transcripts, f)).size - 44) / (2 * SR));
      const txt4 = files4.filter((f) => f.endsWith('.txt')).flatMap((f) => fs.readFileSync(path.join(fourServer.transcripts, f), 'utf8').split('\n').filter(Boolean));
      const txtOrder = txt4.map((l) => l.match(/^\[\d\d:\d\d\] Mic (\d): \S/)?.[1] ?? '?').join('');
      t.check('UI-MIC-05', 'four mics chosen and recorded through the page: four people in turn, then mics 3 and 4 at once, then mic 1: seven lines, each labelled with its speaker\'s mic and in that mic\'s colour; four labelled meters; the server\'s .txt names the same mics and it writes a WAV per mic',
        chosen.fields.length === 4 && chosen.fields.every((f, i) => f.name === `Mic ${i + 1}` && f.value !== 'none') && during.levels.length === 4 && during.levels.every((l, i) => l.who === `Mic ${i + 1}`)
          && said.length === FOUR_MIC_ROOM.lines && /^1234(34|43)1$/.test(order) && said.every((l, i) => l.mic === l.who.replace('Mic ', '') && colours[i] === tileColours[Number(l.mic) - 1])
          && new Set(tileColours).size === 4 && txtOrder === order && wavs4.length === 4 && wavs4.every((f, i) => f.endsWith(`-mic${i + 1}.wav`)) && Math.max(...wavSec4) - Math.min(...wavSec4) < 0.5 && wavSec4[0] >= room.length,
        `menus ${chosen.fields.map((f) => `${f.name}=${f.text}`).join(', ')}; meters ${during.levels.map((l) => l.who).join(', ')}; lines on mics ${order || 'none'} (${said.map((l) => l.text).join(' | ')}); `
          + `colours ${colours.every((c, i) => c === tileColours[Number(said[i]?.mic) - 1]) ? 'as the tiles' : colours.join(' ')}; .txt mics ${txtOrder}; WAVs ${wavs4.map((f, i) => `${f.replace(/^.*-(mic\d)\.wav$/, '$1')} ${wavSec4[i].toFixed(1)} s`).join(', ')}`);
      const captionMics = captions.lines.map((l) => l.mic).join('');
      t.check('UI-MIC-07', 'the four-mic recording as captions (the projector): the newest lines, each with its mic\'s caption colour, the four colours all different and the third or fourth mic\'s among them',
        captions.lines.length >= 2 && order.endsWith(captionMics) && captions.lines.every((l) => l.colour === captions.token[Number(l.mic) - 1]) && new Set(captions.token).size === 4 && /[34]/.test(captionMics),
        `captions of mics ${captionMics || 'none'} (the transcript: ${order}); colours ${captions.lines.every((l) => l.colour === captions.token[Number(l.mic) - 1]) ? 'each its mic\'s' : captions.lines.map((l) => l.colour).join(' ')}; the four: ${captions.token.join(' ')}`);
    }

    {
      // ---------- each mic its own settings: the profiles screen (step 4 of the per-mic plan), on a stand-in ----------
      // The stand-in plays the server: it answers what the page sends with the messages server.ts would send
      // (micSettings, micModels, profileDone, profileRefused), so each check sees the page alone. Everything the page
      // sends is recorded (received). The room's pause is 0.9 s here, so a new profile visibly starts from it.
      const ranges = { vadThreshold: { min: 0.1, max: 0.9, step: 0.05 }, silenceMs: { min: 300, max: 3000, step: 100 }, minSpeechMs: { min: 100, max: 1000, step: 50 }, maxSegmentSec: { min: 5, max: 28, step: 1 }, partialEverySec: { min: 0.3, max: 2, step: 0.1 }, crosstalkDb: { min: 3, max: 20, step: 1 } };
      const roomValues = { vadThreshold: 0.45, silenceMs: 900, minSpeechMs: 250, maxSegmentSec: 20, partialEverySec: 0.6, crosstalkDb: 8 };
      const model = (id, label, installed, cloud = false) => ({ id, label, engine: 'fake', tier: 'recommended', reason: 'for the test', size: '1 GB', download: '1 GB', notes: `${label}, a stand-in.`, cloud, installed, progress: null });
      const modelsMsg: any = { type: 'models', active: 'fake', models: [model('fake', 'Fake model', true), model('fake-2', 'Second model', false), model('cloudy', 'Cloud model', true, true)] };
      const ready = (id) => ({ state: 'ready', message: 'ready', model: id, device: 'CPU', fallback: null });
      const micModels = (mics, warning: string | null = null) => ({ type: 'micModels' as const, mics, loaded: [...new Set<string>(mics.map((m) => m.model))], needMb: 1024, totalMb: 16384, warning });
      const roomModels = micModels([ready('fake'), ready('fake'), ready('fake'), ready('fake')]);
      const profile = (id, name, tuning, modelId: string | null = null) => ({ id, name, tuning: { vadThreshold: 0.45, silenceMs: 900, minSpeechMs: 250, maxSegmentSec: 20, ...tuning }, model: modelId, created: '2026-12-20T10:00:00.000Z', updated: '2026-12-20T10:00:00.000Z' });
      const desk = await fakeServer({ greet: [{ type: 'tuning', values: roomValues, defaults: { ...roomValues, silenceMs: 700 }, ranges }, modelsMsg, { type: 'micSettings', mode: 'shared', assign: [null, null, null, null], profiles: [] }, roomModels] });
      fakes.push(desk);
      const pw = newWindow(1100, 900);
      const p = (code: string) => js(code, pw);
      await pw.loadURL(desk.url);
      await p(`localStorage.clear(); sessionStorage.clear(); localStorage.setItem('mics', JSON.stringify([{ id: '', label: '' }, { id: 'mic-b', label: 'AirPods' }])); window.__confirmed = []; window.confirm = (q) => (window.__confirmed.push(q), false); true`);
      await pw.loadURL(desk.url);
      await waitFor((x) => x.status === 'ready' && x.maxMics >= 2, 10000, pw);
      await sleep(400);
      await p(`window.__confirmed = []; window.confirm = (q) => (window.__confirmed.push(q), false); true`);
      const sent = (type, from = 0) => desk.received.slice(from).filter((m) => m.type === type);
      const mark = () => desk.received.length;
      const view = () => p(`(() => {
        const q = (sel) => document.querySelector(sel);
        const active = document.activeElement;
        return {
          sections: [...document.querySelectorAll('#settings .drawer-section h3')].map((h) => h.textContent),
          modes: [...document.querySelectorAll('[data-mic-mode]')].map((b) => b.dataset.micMode + '=' + b.getAttribute('aria-checked')),
          buttons: [...document.querySelectorAll('#mics .mic-prof')].map((b) => ({ mic: b.dataset.forMic, text: b.textContent, label: b.getAttribute('aria-label'), own: b.classList.contains('own') })),
          lines: [...document.querySelectorAll('#mics .mic-profile')].map((l) => ({ text: l.textContent, cloud: l.classList.contains('cloud') })),
          fields: [...document.querySelectorAll('#mics .field')].map((f) => ({ own: f.classList.contains('own-settings'), free: f.classList.contains('free') })),
          assign: [...document.querySelectorAll('#micAssign .assign-row')].map((r) => ({ slot: r.dataset.slot, value: r.querySelector('select').value, options: [...r.querySelector('select').options].map((o) => o.text), line: r.querySelector('.assign-line').textContent })),
          assignHidden: q('#micAssign').hidden,
          cards: [...document.querySelectorAll('#profileList .profile')].map((c) => ({ id: c.dataset.id, name: c.querySelector('.profile-name').textContent, used: [...c.querySelectorAll('.chip')].map((x) => x.textContent).join(','), sum: c.querySelector('.profile-sum').textContent, model: c.querySelector('.profile-model').textContent, modelCloud: c.querySelector('.profile-model').classList.contains('cloud'), ask: c.querySelector('.profile-ask')?.textContent ?? '', askRole: c.querySelector('.profile-ask')?.getAttribute('role') ?? '', acts: [...c.querySelectorAll('[data-act]')].map((b) => b.dataset.act) })),
          empty: q('#profileList .profile-empty')?.textContent ?? '',
          form: q('.profile-form') ? { title: q('.profile-form-title').textContent, name: q('.pf-name input').value, values: Object.fromEntries(['vadThreshold', 'silenceMs', 'minSpeechMs', 'maxSegmentSec'].map((k) => [k, Number(q('.profile-form [name="' + k + '"]').value)])), model: q('.profile-form select[name="model"]').value, modelNote: q('.pf-model-note').textContent, error: q('.pf-error').hidden ? '' : q('.pf-error').textContent, saveDisabled: q('.profile-form button[type="submit"]').disabled } : null,
          newHidden: q('#newProfile').hidden,
          menu: q('.mic-menu') ? { label: q('.mic-menu').getAttribute('aria-label'), role: q('.mic-menu').getAttribute('role'), items: [...document.querySelectorAll('.mic-menu .menu-item')].map((i) => (i.getAttribute('aria-checked') === 'true' ? '*' : '') + i.textContent), roles: [...new Set([...document.querySelectorAll('.mic-menu .menu-item')].map((i) => i.getAttribute('role')))].join(','), itemRoles: [...document.querySelectorAll('.mic-menu .menu-item')].map((i) => i.getAttribute('role')) } : null,
          expanded: [...document.querySelectorAll('#mics .mic-prof')].map((b) => b.getAttribute('aria-expanded')),
          focus: active?.dataset?.act ?? active?.dataset?.forMic ?? active?.id ?? active?.className ?? '', focusText: active?.textContent ?? '', focusCard: active?.closest?.('.profile')?.dataset.id ?? '',
          micWarning: q('#micWarning').hidden ? '' : q('#micWarning').textContent, modelWarning: q('#modelWarning').hidden ? '' : q('#modelWarning').textContent,
          privacy: q('#privacy').textContent, privacyCloud: q('#privacy').classList.contains('cloud'),
          speechNote: q('#speechNote').textContent, settingsOpen: !q('#settings').hidden,
        };
      })()`);
      const clickSel = (sel) => p(`document.querySelector(${JSON.stringify(sel)}).click()`);
      const keyOn = (sel, k) => p(`document.querySelector(${JSON.stringify(sel)}).dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true }))`);
      const keyFocused = (k) => p(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true }))`);
      const typeName = (text) => p(`(() => { const i = document.querySelector('.pf-name input'); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('input')); })()`);
      const slide = (key, value) => p(`(() => { const i = document.querySelector('.profile-form [name="${key}"]'); i.value = '${value}'; i.dispatchEvent(new Event('input')); i.dispatchEvent(new Event('change')); })()`);
      const submit = () => p(`document.querySelector('.profile-form').requestSubmit()`);
      // A key as the keyboard sends it (a synthetic keydown does not press a focused button; this one does).
      const realKey = async (keyCode: string) => {
        pw.webContents.focus();
        pw.webContents.sendInputEvent({ type: 'keyDown', keyCode });
        if (keyCode === 'Enter') pw.webContents.sendInputEvent({ type: 'char', keyCode: '\r' });
        pw.webContents.sendInputEvent({ type: 'keyUp', keyCode });
        await sleep(150);
      };
      const box = (sel) => p(`(() => { const r = document.querySelector(${JSON.stringify(sel)})?.getBoundingClientRect(); return r ? [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)] : null; })()`);

      // The mode: shared at first, nothing of it on the mics' rows; Each mic its own is sent, and shown once the server says so.
      const layoutShared = { start: await box('#toggle'), settings: await box('#openSettings'), select: await box('#mics .field select'), free: await box('#mics .field.free select') };
      await p(`document.getElementById('openSettings').click()`);
      await sleep(300);
      const atFirst = await view();
      let from = mark();
      await clickSel('[data-mic-mode="perMic"]');
      await sleep(300);
      const beforeAnswer = await view();
      const modeSent = sent('micMode', from).map((m) => m.mode);
      desk.send({ type: 'micSettings', mode: 'perMic', assign: [null, null, null, null], profiles: [] });
      await sleep(300);
      const perMic = await view();
      from = mark();
      await keyOn('[data-mic-mode="perMic"]', 'ArrowLeft');
      await sleep(200);
      const arrowSent = sent('micMode', from).map((m) => m.mode);
      const arrowFocus = await p(`document.activeElement?.dataset.micMode ?? ''`);
      t.check('UI-PROF-01', 'Settings › Microphones: the same settings for all mics at first (no profile button or line on the mics\' rows); "Each mic its own" sends the mode and shows it only once the server answers (until then the tiles and rows stay as they were): a profile button and a line on each chosen mic, none on the free slot, a profile menu per mic in Settings, the Speech detection note naming the room\'s settings; ← sends the other mode',
        atFirst.sections.slice(0, 3).join() === 'Theme,Microphones,Profiles' && atFirst.modes.join() === 'shared=true,perMic=false' && atFirst.buttons.length === 0 && atFirst.lines.length === 0 && atFirst.assignHidden
          && modeSent.join() === 'perMic' && beforeAnswer.buttons.length === 0 && beforeAnswer.modes.join() === 'shared=true,perMic=false'
          && perMic.modes.join() === 'shared=false,perMic=true' && perMic.buttons.length === 2 && perMic.lines.length === 2 && perMic.fields.map((f) => (f.free ? 'free' : f.own ? 'own' : '-')).join() === 'own,own,free'
          && perMic.lines.every((l) => l.text === 'Room\'s settings · Fake model') && perMic.assign.length === 2 && perMic.assign.every((a) => a.value === '' && a.options.join() === 'Room\'s settings') && /room's settings/i.test(perMic.speechNote)
          && arrowSent.join() === 'shared' && arrowFocus === 'shared',
        `sections ${atFirst.sections.join(' / ')}; at first ${atFirst.modes.join(' ')}, ${atFirst.buttons.length} buttons; sent ${modeSent.join() || 'nothing'}, before the answer ${beforeAnswer.buttons.length} buttons and ${beforeAnswer.modes.join(' ')}; then ${perMic.modes.join(' ')}, rows ${perMic.fields.map((f) => (f.free ? 'free' : f.own ? 'own' : '-')).join(' ')}, lines ${perMic.lines.map((l) => l.text).join(' | ')}, Settings rows ${perMic.assign.length}; ← sent ${arrowSent.join() || 'nothing'} (focus ${arrowFocus})`);

      // A new profile: from the room's values; a refused name stays on the form; the same name in other letters is caught here.
      await clickSel('#newProfile');
      await sleep(200);
      const fresh = await view();
      const nameFocused = await p(`document.activeElement === document.querySelector('.pf-name input')`);
      from = mark();
      await submit();
      await sleep(150);
      const blank = await view();
      const blankSent = desk.received.length - from;
      await typeName('  Ana  ');
      await slide('silenceMs', 1500);
      from = mark();
      await submit();
      await sleep(200);
      const created = sent('createProfile', from);
      const waiting = await view();
      desk.send({ type: 'profileRefused', code: 'name-taken', message: 'A profile named "Ana" is already saved. Pick another name.', ref: created[0]?.ref });
      await sleep(200);
      const refused = await view();
      desk.send({ type: 'micSettings', mode: 'perMic', assign: [null, null, null, null], profiles: [profile('a', 'Ana', { silenceMs: 1500 })] });
      await sleep(200);
      from = mark();
      await typeName('ANĂ');
      await submit();
      await sleep(150);
      const sameName = await view();
      const sameSent = sent('createProfile', from).length;
      await typeName('Bogdan');
      from = mark();
      await submit();
      await sleep(150);
      const second = sent('createProfile', from);
      desk.send({ type: 'profileDone', action: 'create', id: 'b', ref: second[0]?.ref });
      desk.send({ type: 'micSettings', mode: 'perMic', assign: [null, null, null, null], profiles: [profile('a', 'Ana', { silenceMs: 1500 }), profile('b', 'Bogdan', {})] });
      await sleep(300);
      const saved = await view();
      const c0 = created[0] ?? {};
      t.check('UI-PROF-02', 'a new profile: an empty list says how to make one; the form starts from the room\'s settings (pause 0.9 s) with the room\'s model and the name focused; no name is not sent; Save sends createProfile with the name tidied, the four values and model null; a name the server refuses shows its message on the form, which stays; the same name in other letters (ANĂ) is caught before sending; once done the form closes and the focus goes back to New profile',
        /No profiles yet/.test(atFirst.empty) && fresh.form?.title === 'New profile' && fresh.form?.values.silenceMs === 900 && fresh.form?.values.vadThreshold === 0.45 && fresh.form?.model === '' && nameFocused && fresh.newHidden
          && blank.form?.error === 'A profile needs a name.' && blankSent === 0 && created.length === 1 && c0.name === 'Ana' && JSON.stringify(c0.tuning) === JSON.stringify({ vadThreshold: 0.45, silenceMs: 1500, minSpeechMs: 250, maxSegmentSec: 20 }) && c0.model === null && typeof c0.ref === 'string'
          && waiting.form?.saveDisabled && refused.form?.error === 'A profile named "Ana" is already saved. Pick another name.' && !refused.form?.saveDisabled
          && /already saved/.test(sameName.form?.error ?? '') && sameSent === 0 && second.length === 1 && saved.form === null && saved.focus === 'newProfile' && saved.cards.map((c) => c.name).join() === 'Ana,Bogdan',
        `empty: "${atFirst.empty.slice(0, 40)}…"; the form "${fresh.form?.title}" at pause ${fresh.form?.values.silenceMs} ms, model "${fresh.form?.model}", name focused ${nameFocused}; no name: "${blank.form?.error}" (${blankSent} sent); sent ${JSON.stringify(c0)}; refused: "${refused.form?.error}"; ANĂ: "${sameName.form?.error}" (${sameSent} sent); after done: form ${saved.form ? 'open' : 'closed'}, focus ${saved.focus}, cards ${saved.cards.map((c) => c.name).join(', ')}`);

      // The cards, and editing one: renamed, its model set to one not downloaded (the download starts once it is saved).
      desk.send({ type: 'micSettings', mode: 'perMic', assign: [null, 'a', null, null], profiles: [profile('a', 'Ana', { silenceMs: 1500 }), profile('b', 'Bogdan', {}, 'cloudy')] });
      await sleep(250);
      const cards = await view();
      await clickSel('.profile[data-id="a"] [data-act="edit"]');
      await sleep(200);
      const editing = await view();
      await typeName('Ana Pop');
      await p(`(() => { const s = document.querySelector('.profile-form select[name="model"]'); s.value = 'fake-2'; s.dispatchEvent(new Event('change')); })()`);
      await sleep(100);
      const picked = await view();
      from = mark();
      await submit();
      await sleep(150);
      const updated = sent('updateProfile', from);
      const installEarly = sent('install', from).length;
      desk.send({ type: 'profileDone', action: 'update', id: 'a', ref: updated[0]?.ref });
      await sleep(200);
      const installs = sent('install', from);
      const afterEdit = await view();
      const u0 = updated[0] ?? {};
      t.check('UI-PROF-03', 'the cards: each profile\'s name, the mics that use it (Ana on Mic 2), its four settings and its model (the room\'s, or its own, the cloud one marked); Edit opens the form in place with its values; renamed and given a model not downloaded, the form says saving starts the download; Save sends updateProfile with its id, and the download (install, select false: the room\'s model stays) only once the server has saved it',
        cards.cards.length === 2 && cards.cards[0].used === '2' && cards.cards[1].used === '' && cards.cards[0].sum === 'Threshold 0.45 · pause 1.5 s · ignore under 250 ms · longest 20 s' && cards.cards[0].model === 'Model: the room\'s (Fake model)' && cards.cards[1].model === 'Model: Cloud model' && cards.cards[1].modelCloud && !cards.cards[0].modelCloud
          && editing.form?.title === 'Edit Ana' && editing.form?.name === 'Ana' && editing.form?.values.silenceMs === 1500 && editing.cards.length === 1 && /saving the profile starts the download \(1 GB\)/.test(picked.form?.modelNote ?? '')
          && u0.id === 'a' && u0.name === 'Ana Pop' && u0.model === 'fake-2' && u0.tuning?.silenceMs === 1500 && installEarly === 0 && installs.length === 1 && installs[0].id === 'fake-2' && installs[0].select === false && afterEdit.form === null,
        `cards ${cards.cards.map((c) => `${c.name} [${c.used}] "${c.sum}" "${c.model}"${c.modelCloud ? ' (marked)' : ''}`).join('; ')}; editing "${editing.form?.title}" (${editing.form?.name}, ${editing.form?.values.silenceMs} ms), note "${picked.form?.modelNote}"; sent ${JSON.stringify(u0)}; install before the answer ${installEarly}, after ${JSON.stringify(installs)}`);

      // Delete asks on the card (never a browser dialog), Keep sends nothing.
      from = mark();
      await clickSel('.profile[data-id="a"] [data-act="delete"]');
      await sleep(150);
      const asking = await view();
      await clickSel('.profile[data-id="a"] [data-act="keep"]');
      await sleep(150);
      const kept = await view();
      const keptSent = desk.received.length - from;
      await clickSel('.profile[data-id="a"] [data-act="delete"]');
      await clickSel('.profile[data-id="a"] [data-act="confirm-delete"]');
      await sleep(150);
      const deleted = sent('deleteProfile', from);
      const goneAtOnce = await view(); // before the server answers
      desk.send({ type: 'profileRefused', code: 'not-saved', message: 'The profiles could not be saved: the disk is full', ref: deleted[0]?.ref });
      await sleep(150);
      const back = await view();
      await clickSel('.profile[data-id="a"] [data-act="delete"]');
      await clickSel('.profile[data-id="a"] [data-act="confirm-delete"]');
      await sleep(150);
      const again = sent('deleteProfile', from);
      desk.send({ type: 'profileDone', action: 'delete', id: 'a', ref: again[1]?.ref });
      desk.send({ type: 'micSettings', mode: 'perMic', assign: [null, null, null, null], profiles: [profile('b', 'Bogdan', {}, 'cloudy')] });
      await sleep(200);
      const done = await view();
      // Pressed while the connection is down (the server restarting): send() drops the message and no answer comes. Once
      // the page has connected again the card is back, and Save on an open form works again.
      const connectionsBefore = desk.connections();
      desk.drop();
      await sleep(200);
      const fromDown = mark();
      await clickSel('.profile[data-id="b"] [data-act="delete"]');
      await clickSel('.profile[data-id="b"] [data-act="confirm-delete"]');
      await clickSel('#newProfile');
      await sleep(150);
      await typeName('Elena');
      await submit();
      await sleep(150);
      const offline = await view();
      await until(() => desk.connections() > connectionsBefore, 6000);
      await sleep(400);
      desk.send({ type: 'micSettings', mode: 'perMic', assign: [null, null, null, null], profiles: [profile('b', 'Bogdan', {}, 'cloudy')] });
      await sleep(250);
      const reconnected = await view();
      // The profile changes pressed while it was down (the page's own messages on connecting again, its devices and
      // options, are not them).
      const sinceDown = desk.received.slice(fromDown) as { type: string }[];
      const sentWhileDown = sinceDown.filter((m) => /Profile$/.test(m.type)).length;
      await clickSel('.profile-form [data-act="cancel"]');
      const dialogs = await p('window.__confirmed.length');
      t.check('UI-PROF-04', 'Delete asks on the card itself, as an alert naming the mics that go back to the room\'s settings ("Mic 2 goes back"), with Delete profile focused and Keep; Keep sends nothing; Delete profile sends deleteProfile and the card goes at once, the focus on the next card\'s Edit; refused (not saved), the card comes back saying why; done, it stays gone; pressed while the connection is down (nothing reaches the server), the card comes back once the page has connected again, and Save on an open form works again; no browser dialog',
        asking.cards[0].ask === 'Delete Ana? Mic 2 goes back to the room\'s settings.' && asking.cards[0].askRole === 'alert' && asking.cards[0].acts.join() === 'confirm-delete,keep' && asking.focus === 'confirm-delete'
          && kept.cards[0].ask === '' && keptSent === 0 && deleted.length === 1 && deleted[0].id === 'a'
          && goneAtOnce.cards.map((c) => c.id).join() === 'b' && goneAtOnce.focus === 'edit' && goneAtOnce.focusCard === 'b'
          && back.cards.map((c) => c.id).join() === 'a,b' && back.cards[0].ask === 'Not deleted: The profiles could not be saved: the disk is full' && back.cards[0].askRole === 'alert' && back.cards[0].acts.join() === 'edit,delete'
          && again.length === 2 && done.cards.map((c) => c.id).join() === 'b'
          && offline.cards.length === 0 && offline.form?.saveDisabled && sentWhileDown === 0
          && reconnected.cards.map((c) => c.id).join() === 'b' && reconnected.form?.name === 'Elena' && reconnected.form?.saveDisabled === false && dialogs === 0,
        `"${asking.cards[0].ask}" (${asking.cards[0].askRole}; ${asking.cards[0].acts.join(' / ')}, focus ${asking.focus}); Keep: ${keptSent} sent; Delete profile: ${JSON.stringify(deleted)}, cards before the answer ${goneAtOnce.cards.map((c) => c.name).join(', ')}, focus ${goneAtOnce.focus} on ${goneAtOnce.focusCard}; refused: cards ${back.cards.map((c) => c.name).join(', ')}, "${back.cards[0]?.ask}"; done: ${done.cards.map((c) => c.name).join(', ')}; while the connection was down: cards ${offline.cards.map((c) => c.name).join(', ') || 'none'}, Save ${offline.form?.saveDisabled ? 'waiting' : 'usable'}, ${sentWhileDown} profile changes reached the server (since the drop: ${sinceDown.map((m) => m.type).join(', ') || 'nothing'}); connected again: cards ${reconnected.cards.map((c) => c.name).join(', ')}, form "${reconnected.form?.name}", Save ${reconnected.form?.saveDisabled ? 'still waiting' : 'usable'}; dialogs ${dialogs}`);

      // A mic's menu in the main window: the room's settings and every profile, the one in use ticked; keys; a new profile for that mic.
      await p(`document.getElementById('settingsClose').click()`);
      desk.send({ type: 'micSettings', mode: 'perMic', assign: [null, 'a', null, null], profiles: [profile('a', 'Ana Pop', { silenceMs: 1500 }, 'fake-2'), profile('b', 'Bogdan', {}, 'cloudy')] });
      await sleep(250);
      const rows = await view();
      await clickSel('.mic-prof[data-for-mic="1"]');
      await sleep(150);
      const opened = await view();
      await keyFocused('ArrowDown');
      const moved = await view();
      from = mark();
      await realKey('Enter');
      const chose = sent('assign', from);
      const closed = await view();
      await clickSel('.mic-prof[data-for-mic="1"]');
      await sleep(100);
      from = mark();
      await keyFocused('Escape');
      await sleep(100);
      const escaped = await view();
      await clickSel('.mic-prof[data-for-mic="0"]');
      await sleep(100);
      await p(`document.querySelector('.transcript').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`);
      await sleep(100);
      const outside = await view();
      // The other keys: End, Home, ↑ (round to the last), and Tab, which leaves the menu closed to the browser's next stop.
      await clickSel('.mic-prof[data-for-mic="1"]');
      await sleep(100);
      await keyFocused('End');
      const atEnd = await view();
      await keyFocused('Home');
      const atHome = await view();
      await keyFocused('ArrowUp');
      const roundUp = await view();
      await keyFocused('Tab');
      await sleep(100);
      const tabbed = await view();
      const quiet = desk.received.length - from;
      // Edit Ana Pop… opens Settings on Ana Pop's form; All profiles… opens Settings at Profiles, no form.
      await clickSel('.mic-prof[data-for-mic="1"]');
      await sleep(100);
      await clickSel('.mic-menu [data-act="edit"]');
      await sleep(250);
      const editFromMenu = await view();
      await clickSel('.profile-form [data-act="cancel"]');
      await p(`document.getElementById('settingsClose').click()`);
      await sleep(150);
      await clickSel('.mic-prof[data-for-mic="1"]');
      await sleep(100);
      await clickSel('.mic-menu [data-act="all"]');
      await sleep(250);
      const allFromMenu = await view();
      const profilesInView = await p(`(() => { const r = document.querySelector('.sec-profiles').getBoundingClientRect(); return r.top >= 0 && r.top < innerHeight; })()`);
      await p(`document.getElementById('settingsClose').click()`);
      await sleep(150);
      await clickSel('.mic-prof[data-for-mic="1"]');
      await sleep(100);
      await sleep(400); // capturePage gives the last frame painted, which can be from before the last steps
      await shot('profiles-menu', pw);
      await clickSel('.mic-menu [data-act="new"]');
      await sleep(250);
      const forMic = await view();
      await typeName('Carmen');
      from = mark();
      await submit();
      await sleep(150);
      const made = sent('createProfile', from);
      desk.send({ type: 'profileDone', action: 'create', id: 'c', ref: made[0]?.ref });
      await sleep(200);
      const given = sent('assign', from);
      t.check('UI-PROF-05', 'each mic\'s button on its row: its profile\'s initials (AP) or a sliders mark for the room\'s settings; it opens a menu (role menu) of the room\'s settings and every profile (menuitemradio), the one in use ticked and focused, then Calibrate Mic 2…, New profile for Mic 2…, Edit Ana Pop… and All profiles… (menuitem); ↓ and a real Enter give Mic 2 Bogdan (assign) and close it, the focus back on the button; End, Home and ↑ (round to the last) move the focus; Tab, Esc and a press outside close it sending nothing; Edit Ana Pop… opens Settings on her form, All profiles… at Profiles with no form; New profile for Mic 2… opens Settings on a form for Mic 2, and the new profile is given to Mic 2 once saved',
        rows.buttons.map((b) => b.text).join() === ',AP' && rows.buttons[1].own && rows.buttons[1].label === 'Mic 2\'s profile: Ana Pop, AP' && rows.buttons[0].label === 'Mic 1\'s profile: room\'s settings'
          && opened.menu?.role === 'menu' && opened.menu?.items.join('|') === 'Room\'s settings|*Ana Pop|Bogdan|Calibrate Mic 2…|New profile for Mic 2…|Edit Ana Pop…|All profiles…' && opened.focusText === 'Ana Pop' && opened.expanded[1] === 'true'
          && opened.menu?.itemRoles.join() === 'menuitemradio,menuitemradio,menuitemradio,menuitem,menuitem,menuitem,menuitem'
          && moved.focusText === 'Bogdan' && chose.length === 1 && chose[0].mic === 1 && chose[0].profile === 'b' && closed.menu === null && closed.focus === '1' && closed.expanded[1] === 'false'
          && atEnd.focusText === 'All profiles…' && atHome.focusText === 'Room\'s settings' && roundUp.focusText === 'All profiles…' && tabbed.menu === null && tabbed.expanded[1] === 'false'
          && escaped.menu === null && outside.menu === null && quiet === 0
          && editFromMenu.settingsOpen && editFromMenu.form?.title === 'Edit Ana Pop' && allFromMenu.settingsOpen && allFromMenu.form === null && profilesInView
          && forMic.settingsOpen && forMic.form?.title === 'New profile for Mic 2' && made.length === 1 && given.length === 1 && given[0].mic === 1 && given[0].profile === 'c',
        `buttons ${rows.buttons.map((b) => b.text || '(sliders)').join(', ')}; menu ${opened.menu?.role}: ${opened.menu?.items.join(' | ')} (${opened.menu?.itemRoles.join(' ')}; focus ${opened.focusText}); ↓ ${moved.focusText}; Enter sent ${JSON.stringify(chose)}, menu ${closed.menu ? 'open' : 'closed'}, focus ${closed.focus}; End ${atEnd.focusText}, Home ${atHome.focusText}, ↑ ${roundUp.focusText}; Tab ${tabbed.menu ? 'open' : 'closed'}, Esc ${escaped.menu ? 'open' : 'closed'}, outside ${outside.menu ? 'open' : 'closed'}, ${quiet} sent; Edit…: "${editFromMenu.form?.title}"; All profiles…: Settings ${allFromMenu.settingsOpen ? 'open' : 'closed'}, form ${allFromMenu.form ? 'open' : 'none'}, Profiles ${profilesInView ? 'in view' : 'not in view'}; for Mic 2: "${forMic.form?.title}", then ${JSON.stringify(given)}`);

      // Each mic's line: its profile, its model and the model's state; the memory warning; a mic on the cloud model alone.
      await p(`document.getElementById('settingsClose').click()`);
      desk.send({ type: 'micSettings', mode: 'perMic', assign: [null, 'a', null, null], profiles: [profile('a', 'Ana Pop', { silenceMs: 1500 }, 'fake-2'), profile('b', 'Bogdan', {}, 'cloudy')] });
      const warning = '2 models run at the same time and share this computer, so each one is slower. If the text falls behind, use the same model on more mics.';
      desk.send(micModels([ready('fake'), { state: 'loading', message: 'Loading Second model', model: 'fake-2', device: null, fallback: null }, ready('fake'), ready('fake')], warning));
      await sleep(250);
      const loading = await view();
      await p(`document.getElementById('openSettings').click()`);
      await sleep(200);
      const inSettings = await view();
      await sleep(400); // capturePage gives the last frame painted, which can be from before the last steps
      await shot('profiles-settings', pw);
      await p(`document.getElementById('settingsClose').click()`);
      desk.send({ type: 'micSettings', mode: 'perMic', assign: [null, 'b', null, null], profiles: [profile('a', 'Ana Pop', { silenceMs: 1500 }, 'fake-2'), profile('b', 'Bogdan', {}, 'cloudy')] });
      desk.send(micModels([ready('fake'), ready('cloudy'), ready('fake'), ready('fake')]));
      await sleep(250);
      const onCloud = await view();
      // The other states of a mic's model: not downloaded, its download's progress (written into the same line), could not start.
      const failed = (id, message) => ({ state: 'error', message, model: id, device: null, fallback: null });
      const lineState = () => p(`(() => { const l = document.querySelectorAll('#mics .mic-profile')[1]; const s = document.querySelectorAll('#micAssign .assign-line')[1]; const was = l.__same === true; l.__same = true; return { text: l.textContent, pending: l.classList.contains('pending'), same: was, settings: s?.textContent ?? '' }; })()`);
      desk.send({ type: 'micSettings', mode: 'perMic', assign: [null, 'a', null, null], profiles: [profile('a', 'Ana Pop', { silenceMs: 1500 }, 'fake-2'), profile('b', 'Bogdan', {}, 'cloudy')] });
      desk.send(micModels([ready('fake'), failed('fake-2', 'Second model is not downloaded yet'), ready('fake'), ready('fake')]));
      await sleep(250);
      const notDownloaded = await lineState();
      desk.send({ type: 'progress', id: 'fake-2', progress: 0.42 });
      await sleep(150);
      const downloading = await lineState();
      desk.send({ type: 'progress', id: 'fake-2', progress: 0.875 });
      await sleep(150);
      const further = await lineState();
      desk.send(modelsMsg); // the download stopped: no progress
      desk.send(micModels([ready('fake'), failed('fake-2', 'Second model could not start: not enough memory'), ready('fake'), ready('fake')]));
      await sleep(250);
      const couldNot = await lineState();
      t.check('UI-PROF-06', 'each mic\'s line says its profile and model, and the model\'s state while it is not ready (Mic 2: Ana Pop · Second model · loading…, Mic 1: Room\'s settings · Fake model), in the main window and in Settings › Microphones: not downloaded, downloading 42% then 87% (the progress written into the same line), could not start; the memory warning shows under the mics and in Settings; a mic whose profile uses the cloud model: its line marked, and the footer says that Mic 2 alone sends its speech to the internet',
        loading.lines.map((l) => l.text).join('|') === 'Room\'s settings · Fake model|Ana Pop · Second model · loading…' && loading.micWarning === warning
          && inSettings.assign.map((a) => a.line).join('|') === 'Room\'s settings · Fake model|Ana Pop · Second model · loading…' && inSettings.assign[1].value === 'a' && inSettings.modelWarning === warning
          && onCloud.lines[1]?.cloud && !onCloud.lines[0]?.cloud && onCloud.micWarning === '' && onCloud.privacyCloud && /^Mic 2 sends its speech to the internet \(Cloud model\)/.test(onCloud.privacy)
          && notDownloaded.text === 'Ana Pop · Second model · not downloaded' && notDownloaded.pending && notDownloaded.settings === notDownloaded.text
          && downloading.text === 'Ana Pop · Second model · downloading 42%' && downloading.same && downloading.settings === downloading.text && further.text === 'Ana Pop · Second model · downloading 87%' && further.same
          && couldNot.text === 'Ana Pop · Second model · could not start' && couldNot.pending,
        `lines ${loading.lines.map((l) => l.text).join(' | ')}; warning ${loading.micWarning ? 'shown' : 'none'}; Settings ${inSettings.assign.map((a) => a.line).join(' | ')}, warning ${inSettings.modelWarning ? 'shown' : 'none'}; on the cloud: ${onCloud.lines.map((l) => `${l.text}${l.cloud ? ' (cloud)' : ''}`).join(' | ')}; footer "${onCloud.privacy}"; then "${notDownloaded.text}", "${downloading.text}" (${downloading.same ? 'same line' : 'a new line'}; Settings "${downloading.settings}"), "${further.text}", "${couldNot.text}"`);

      // ---- what has the focus keeps it while the server speaks ----
      const anaPop = profile('a', 'Ana Pop', { silenceMs: 1500 }, 'fake-2');
      const settingsWith = (bName, assign: (string | null)[] = [null, 'a', null, null], mode = 'perMic') => ({ type: 'micSettings', mode, assign, profiles: [anaPop, profile('b', bName, {}, 'cloudy')] });
      const focusMark = () => p(`(() => { document.activeElement.__kept = true; return true; })()`);
      const focusKept = () => p(`(() => { const a = document.activeElement; return { kept: a?.__kept === true, tag: a?.tagName ?? '', value: a?.value ?? '', caret: a?.selectionStart ?? null, text: a?.textContent ?? '' }; })()`);
      const focusRow = () => p(`(() => { const a = document.activeElement; const f = a?.closest('#mics .field'); return { tag: a?.tagName ?? '', row: f ? [...f.parentElement.children].indexOf(f) : -1 }; })()`);
      // A model loads, the models list comes again, another window renames Bogdan (and gives Mic 2 a profile).
      const chatter = (bName, assign?: (string | null)[]) => {
        desk.send(micModels([ready('fake'), ready('fake-2'), ready('fake'), ready('fake')]));
        desk.send(modelsMsg);
        desk.send(settingsWith(bName, assign));
      };
      await p(`document.getElementById('openSettings').click()`);
      await sleep(200);
      await clickSel('#newProfile');
      await sleep(200);
      await typeName('Dana');
      await p(`(() => { const i = document.querySelector('.pf-name input'); i.focus(); i.setSelectionRange(2, 2); })()`);
      await focusMark();
      chatter('Bogdan B');
      await sleep(300);
      const inName = await focusKept();
      const cardsMeanwhile = (await view()).cards.map((c) => c.name).join();
      await p(`(() => { const s = document.querySelector('.profile-form select[name="model"]'); s.focus(); s.value = 'fake-2'; s.dispatchEvent(new Event('change')); })()`);
      await focusMark();
      desk.send({ type: 'progress', id: 'fake-2', progress: 0.5 });
      await sleep(200);
      const inModel = await focusKept();
      const modelOption = await p(`document.querySelector('.profile-form select[name="model"]').selectedOptions[0]?.text ?? ''`);
      desk.send(modelsMsg); // the download stopped: no progress
      await clickSel('.profile-form [data-act="cancel"]');
      await p(`document.querySelector('#micAssign .assign-row:nth-child(2) select').focus()`);
      await focusMark();
      chatter('Bogdan C');
      await sleep(300);
      const inAssign = await focusKept();
      const assignChoices = (await view()).assign[1]?.options.join('|');
      await p(`document.getElementById('settingsClose').click()`);
      await sleep(150);
      await p(`document.querySelector('.mic-prof[data-for-mic="1"]').focus()`);
      await focusMark();
      chatter('Bogdan D', [null, 'b', null, null]);
      await sleep(300);
      const onButton = await focusKept();
      await clickSel('.mic-prof[data-for-mic="1"]'); // the focus on the ticked item, Bogdan D
      await sleep(100);
      chatter('Bogdan E', [null, 'b', null, null]);
      await sleep(300);
      const inMenu = { ...(await focusKept()), items: (await view()).menu?.items.join('|') ?? '' };
      await keyFocused('Escape');
      await sleep(100);
      // Drawn again: the same settings for all mics (no buttons), then each its own again; the focus stays on Mic 2's row.
      await p(`document.querySelector('.mic-prof[data-for-mic="1"]').focus()`);
      desk.send(settingsWith('Bogdan E', [null, 'b', null, null], 'shared'));
      await sleep(250);
      const redrawn = await focusRow();
      desk.send(settingsWith('Bogdan E', [null, 'b', null, null]));
      await sleep(250);
      const redrawnBack = await focusRow();
      t.check('UI-PROF-09', 'what has the focus keeps it while the server speaks (a model loads, the models list comes again, another window renames Bogdan or gives Mic 2 a profile): the open form\'s name with its text and caret (the cards meanwhile renamed), its model menu while a download\'s progress comes in (its words updated), Mic 2\'s menu in Settings › Microphones (its choices renamed), Mic 2\'s button in the main window (its initials updated), the item of an open mic menu (renamed, the menu still open); the mic rows drawn again for the mode, the focus stays on Mic 2\'s row',
        inName.kept && inName.value === 'Dana' && inName.caret === 2 && cardsMeanwhile === 'Ana Pop,Bogdan B'
          && inModel.kept && modelOption === 'Second model (downloading 50%)'
          && inAssign.kept && assignChoices === 'Room\'s settings|Ana Pop|Bogdan C'
          && onButton.kept && onButton.text === 'BD'
          && inMenu.text === 'Bogdan E' && inMenu.items === 'Room\'s settings|Ana Pop|*Bogdan E|Calibrate Mic 2…|New profile for Mic 2…|Edit Bogdan E…|All profiles…'
          && redrawn.tag === 'SELECT' && redrawn.row === 1 && redrawnBack.tag === 'SELECT' && redrawnBack.row === 1,
        `name: ${inName.kept ? 'kept' : `lost (on ${inName.tag})`}, "${inName.value}" caret ${inName.caret}, cards ${cardsMeanwhile}; model menu ${inModel.kept ? 'kept' : `lost (on ${inModel.tag})`}, "${modelOption}"; Settings menu ${inAssign.kept ? 'kept' : `lost (on ${inAssign.tag})`}, ${assignChoices}; button ${onButton.kept ? 'kept' : `lost (on ${onButton.tag})`}, "${onButton.text}"; menu item "${inMenu.text}", menu ${inMenu.items || 'closed'}; drawn again: ${redrawn.tag} on row ${redrawn.row}, back: ${redrawnBack.tag} on row ${redrawnBack.row}`);

      // ---- Settings › Microphones gives a mic a profile; renames; a new profile with a model not downloaded ----
      desk.send({ type: 'micSettings', mode: 'perMic', assign: [null, null, null, null], profiles: [profile('a', 'Ana', {}), profile('b', 'Bogdan', {}, 'cloudy')] });
      desk.send(micModels([ready('fake'), ready('fake'), ready('fake'), ready('fake')]));
      await p(`document.getElementById('openSettings').click()`);
      await sleep(250);
      const pick = (value) => p(`(() => { const s = document.querySelector('#micAssign .assign-row:nth-child(2) select'); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change')); })()`);
      from = mark();
      await pick('b');
      await pick('');
      await sleep(100);
      const assigned = sent('assign', from);
      await clickSel('.profile[data-id="a"] [data-act="edit"]');
      await sleep(200);
      await typeName('ANA');
      from = mark();
      await submit();
      await sleep(150);
      const renamed = sent('updateProfile', from);
      const renaming = await view();
      desk.send({ type: 'profileRefused', code: 'not-saved', message: 'The profiles could not be saved: the disk is full', ref: renamed[0]?.ref });
      await sleep(150);
      const renameRefused = await view();
      const nameFocusedAgain = await p(`document.activeElement === document.querySelector('.pf-name input')`);
      await typeName('bogdan');
      from = mark();
      await submit();
      await sleep(150);
      const takenRename = await view();
      const takenSent = sent('updateProfile', from).length;
      await clickSel('.profile-form [data-act="cancel"]');
      await clickSel('#newProfile');
      await sleep(200);
      await typeName('Dana');
      await p(`(() => { const s = document.querySelector('.profile-form select[name="model"]'); s.value = 'fake-2'; s.dispatchEvent(new Event('change')); })()`);
      await sleep(100);
      const newWithModel = await view();
      from = mark();
      await submit();
      await sleep(150);
      const createdDana = sent('createProfile', from);
      const installBefore = sent('install', from).length;
      desk.send({ type: 'profileDone', action: 'create', id: 'd', ref: createdDana[0]?.ref });
      await sleep(200);
      const installAfter = sent('install', from);
      const assignAfter = sent('assign', from).length;
      const afterDana = await view();
      t.check('UI-PROF-10', 'Settings › Microphones: Mic 2\'s menu sends assign (Bogdan, then the room\'s settings: null); Ana renamed ANA (the same name in other letters, her own) is sent; refused (not saved), the message stays on her form with Save usable again and the name focused; renamed to another\'s name in other letters (bogdan), caught before sending; a new profile Dana with a model not downloaded says saving starts the download, sends createProfile with that model, and the download (install, select false) only once saved, no mic given',
        assigned.map((m) => `${m.mic}:${m.profile}`).join() === '1:b,1:null'
          && renamed.length === 1 && renamed[0].id === 'a' && renamed[0].name === 'ANA' && renaming.form?.error === '' && renaming.form?.saveDisabled
          && renameRefused.form?.title === 'Edit Ana' && renameRefused.form?.error === 'The profiles could not be saved: the disk is full' && !renameRefused.form?.saveDisabled && nameFocusedAgain
          && /already saved/.test(takenRename.form?.error ?? '') && takenSent === 0
          && /saving the profile starts the download \(1 GB\)/.test(newWithModel.form?.modelNote ?? '') && createdDana.length === 1 && createdDana[0].name === 'Dana' && createdDana[0].model === 'fake-2'
          && installBefore === 0 && installAfter.length === 1 && installAfter[0].id === 'fake-2' && installAfter[0].select === false && assignAfter === 0 && afterDana.form === null,
        `Settings menu sent ${assigned.map((m) => `${m.mic}:${m.profile}`).join(', ')}; ANA sent ${JSON.stringify(renamed.map((m) => ({ id: m.id, name: m.name })))}, error "${renaming.form?.error}"; refused: "${renameRefused.form?.error}", Save ${renameRefused.form?.saveDisabled ? 'disabled' : 'usable'}, name ${nameFocusedAgain ? 'focused' : 'not focused'}; bogdan: "${takenRename.form?.error}" (${takenSent} sent); Dana: note "${newWithModel.form?.modelNote}", sent ${JSON.stringify(createdDana.map((m) => ({ name: m.name, model: m.model })))}, install before ${installBefore}, after ${JSON.stringify(installAfter)}, assign ${assignAfter}`);

      // ---- the footer with each mic its own ----
      await p(`document.getElementById('settingsClose').click()`);
      const footer = async (assign: (string | null)[], mics, active = 'fake') => {
        desk.send({ ...modelsMsg, active });
        desk.send({ type: 'micSettings', mode: 'perMic', assign, profiles: [profile('a', 'Ana', {}), profile('b', 'Bogdan', {}, 'cloudy')] });
        desk.send(micModels(mics));
        await sleep(250);
        const v = await view();
        return { text: v.privacy, cloud: v.privacyCloud };
      };
      const allLocal = await footer([null, null, null, null], [ready('fake'), ready('fake'), ready('fake'), ready('fake')]);
      const everyMic = await footer(['b', 'b', null, null], [ready('cloudy'), ready('cloudy'), ready('fake'), ready('fake')]);
      const roomCloud = await footer([null, null, null, null], [ready('cloudy'), ready('cloudy'), ready('cloudy'), ready('cloudy')], 'cloudy');
      const oneLocal = await footer(['a', null, null, null], [ready('fake'), ready('cloudy'), ready('cloudy'), ready('cloudy')], 'cloudy');
      t.check('UI-PROF-11', 'the footer with each mic its own: every mic on a local model, the local note; both mics on a profile with the cloud model while the room\'s is local, "Every mic sends its speech to the internet (Cloud model) for transcription." with no word of other mics; the room\'s model the cloud one, the room\'s wording; Mic 1 on a local profile under a cloud room, Mic 2 alone sends, the other mics stay',
        /No audio leaves/.test(allLocal.text) && !allLocal.cloud
          && everyMic.text === 'Every mic sends its speech to the internet (Cloud model) for transcription.' && everyMic.cloud
          && roomCloud.text === 'Cloud model sends the speech to the internet for transcription. The other models run on this computer.' && roomCloud.cloud
          && oneLocal.text === 'Mic 2 sends its speech to the internet (Cloud model) for transcription. The other mics stay on this computer.' && oneLocal.cloud,
        `all local: "${allLocal.text}"; every mic on Bogdan: "${everyMic.text}"; the room's cloud: "${roomCloud.text}"; Mic 1 on Ana: "${oneLocal.text}"`);
      // Back to how UI-PROF-06 left it, for the layout below.
      desk.send(modelsMsg);
      desk.send({ type: 'micSettings', mode: 'perMic', assign: [null, 'b', null, null], profiles: [profile('a', 'Ana Pop', { silenceMs: 1500 }, 'fake-2'), profile('b', 'Bogdan', {}, 'cloudy')] });
      desk.send(micModels([ready('fake'), ready('cloudy'), ready('fake'), ready('fake')]));
      await sleep(250);

      // The button takes the 40 px the design left after the menu: nothing else moves, also at phone width.
      const layoutOwn = { start: await box('#toggle'), settings: await box('#openSettings'), select: await box('#mics .field select'), free: await box('#mics .field.free select'), button: await box('.mic-prof[data-for-mic="0"]') };
      await resize(pw, 390, 900);
      await sleep(400);
      const phone = await p(`(() => { const b = document.querySelector('.mic-prof').getBoundingClientRect(); const s = document.querySelector('#mics .field select').getBoundingClientRect(); return { scroll: document.documentElement.scrollWidth > document.documentElement.clientWidth, button: [Math.round(b.width), Math.round(b.height)], gap: Math.round(b.left - s.right), right: Math.round(b.right), freeRight: Math.round(document.querySelector('#mics .field.free select').getBoundingClientRect().right) }; })()`);
      await shot('profiles-phone', pw);

      // Calibrating from the main page (step 5): Calibrate Mic 2… in Mic 2's menu and Calibrate a person… in Settings ›
      // Profiles open the calibration's window (window.open, recorded here); a profile a calibration made says so on its card.
      await resize(pw, 1100, 900);
      await p(`window.__opened = []; window.__focused = 0; window.__told = []; window.open = (url, name, features) => (window.__opened.push([url, name, features]), (window.__win = { closed: false, focus: () => window.__focused++, postMessage: (msg, origin) => window.__told.push([msg, origin]) })); true`);
      await clickSel('.mic-prof[data-for-mic="1"]');
      await sleep(150);
      const calMenu = await view();
      await clickSel('.mic-menu [data-act="calibrate"]');
      await sleep(150);
      const afterItem = await view();
      await p(`document.getElementById('openSettings').click()`);
      await sleep(200);
      const personButton = await p(`document.getElementById('calibrateProfile').textContent`);
      await clickSel('#calibrateProfile'); // the window opened for Mic 2 is still open: brought to the front
      await sleep(150);
      await p(`document.getElementById('settingsClose').click()`);
      await sleep(150);
      await clickSel('.mic-prof[data-for-mic="0"]'); // Calibrate Mic 1… while it is open: told which mic, brought to the front
      await sleep(150);
      await clickSel('.mic-menu [data-act="calibrate"]');
      await sleep(150);
      const whileOpen = await p('({ opened: window.__opened.length, focused: window.__focused, told: window.__told, origin: location.origin })');
      await p(`document.getElementById('openSettings').click()`);
      await sleep(200);
      await p('window.__win.closed = true');
      await clickSel('#calibrateProfile');
      await sleep(150);
      // As a real save leaves them: the calibration measured a few minutes before the profile was saved (the person read
      // the result and typed the name), created and updated the save's time until changed by hand.
      const calibration = (mic) => ({ at: '2026-12-20T09:55:00.000Z', mic, noiseDb: -58.2, speechAboveNoiseDb: 24.1, verdict: 'own', model: null });
      desk.send({ type: 'micSettings', mode: 'perMic', assign: [null, 'b', null, null], profiles: [
        { ...profile('a', 'Ana Pop', { silenceMs: 1500 }, 'fake-2'), calibration: calibration(1) }, // saved by the calibration, as it was
        { ...profile('b', 'Bogdan', {}, 'cloudy'), updated: '2026-12-21T09:00:00.000Z', calibration: calibration(null) }, // changed by hand since
        profile('c', 'Carmen', {}), // made by hand
      ] });
      await sleep(250);
      const calCards = await p(`[...document.querySelectorAll('#profileList .profile')].map((c) => c.querySelector('.profile-cal')?.textContent ?? '')`);
      const day = await p(`new Date('2026-12-20T09:55:00.000Z').toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })`);
      const openedUrls = await p('window.__opened');
      t.check('UI-PROF-12', 'calibrating from the main page: Mic 2\'s menu has Calibrate Mic 2… after the profiles, which closes the menu and opens /?calibrate&mic=2 in the calibration window; Settings › Profiles has Calibrate a person…, which brings that window to the front while it is open (a calibration there is not lost), as Calibrate Mic 1… does, telling it which mic (a message to that window, from this origin: it offers to switch, UI-PREP-26), and once it is closed opens /?calibrate; a profile saved by a calibration says on its card when, and on which mic ("Calibrated <date> on Mic 2"; the calibration minutes before the save, created and updated the same), with ", edited since" once changed by hand after the save; one made by hand says nothing of it',
        calMenu.menu?.items.join('|') === 'Room\'s settings|Ana Pop|*Bogdan|Calibrate Mic 2…|New profile for Mic 2…|Edit Bogdan…|All profiles…' && afterItem.menu === null
          && JSON.stringify(openedUrls) === JSON.stringify([['/?calibrate&mic=2', 'calibrate', 'popup,width=1100,height=820'], ['/?calibrate', 'calibrate', 'popup,width=1100,height=820']])
          && whileOpen.opened === 1 && whileOpen.focused === 2 && JSON.stringify(whileOpen.told) === JSON.stringify([[{ type: 'calibrate', mic: 0 }, whileOpen.origin]]) && personButton === 'Calibrate a person…' && calCards.join('|') === `Calibrated ${day} on Mic 2|Calibrated ${day}, edited since|`,
        `menu ${calMenu.menu?.items.join(' | ')}, then ${afterItem.menu ? 'still open' : 'closed'}; opened ${JSON.stringify(openedUrls)}; while the first was open ${whileOpen.opened} opened, ${whileOpen.focused} brought to the front, told ${JSON.stringify(whileOpen.told)}; Settings: "${personButton}"; cards: ${calCards.map((c) => c || '(nothing)').join(' / ')}`);
      pw.destroy();
      const sameBox = (a, b) => String(a) === String(b);
      t.check('UI-PROF-07', 'the mic\'s button is the 40 px square after its menu (44 px at phone width): Start and Settings keep their place and size, the free slot\'s menu its left edge and size (the profile lines push it down), the menu narrows by the button and a gap, the button ends where the free slot\'s menu ends; no sideways scrolling at 390 px',
        sameBox(layoutShared.start, layoutOwn.start) && sameBox(layoutShared.settings, layoutOwn.settings) && sameBox([layoutShared.free[0], layoutShared.free[2], layoutShared.free[3]], [layoutOwn.free[0], layoutOwn.free[2], layoutOwn.free[3]]) && layoutOwn.button?.[2] === 40 && layoutOwn.button?.[3] === 40
          && layoutOwn.select[0] === layoutShared.select[0] && layoutShared.select[2] - layoutOwn.select[2] === 50 && layoutOwn.button[0] + 40 === layoutShared.free[0] + layoutShared.free[2]
          && !phone.scroll && phone.button.join() === '44,44' && phone.right === phone.freeRight,
        `shared: menu ${layoutShared.select}, free ${layoutShared.free}; own: menu ${layoutOwn.select}, free ${layoutOwn.free}, button ${layoutOwn.button}, Start ${sameBox(layoutShared.start, layoutOwn.start) ? 'unmoved' : `${layoutShared.start} → ${layoutOwn.start}`}, Settings ${sameBox(layoutShared.settings, layoutOwn.settings) ? 'unmoved' : `${layoutShared.settings} → ${layoutOwn.settings}`}; phone: button ${phone.button.join('×')}, right ${phone.right} (free ${phone.freeRight}), ${phone.scroll ? 'scrolls sideways' : 'no sideways scroll'}`);
    }

    {
      // ---------- the profiles end to end: a real server (its model the ElevenLabs stand-in, so no speech model) ----------
      const fake = await fakeElevenLabs();
      fakes.push(fake);
      const real = await serve({ model: 'elevenlabs-scribe-v2', env: { ELEVENLABS_API_KEY: 'test-key', ELEVENLABS_BASE_URL: fake.url } });
      const rw = newWindow(1100, 900);
      const r = (code: string) => js(code, rw);
      await open(real, rw);
      const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
      const profilesFile = path.join(real.dir, 'profiles.json');
      const rowsNow = () => r(`[...document.querySelectorAll('#mics .mic-prof')].map((b) => b.textContent + '|' + b.parentElement.querySelector('.mic-profile').textContent)`);
      await r(`document.getElementById('openSettings').click()`);
      await r(`document.querySelector('[data-mic-mode="perMic"]').click()`);
      await until(() => r(`document.querySelectorAll('#mics .mic-prof').length === 1`), 3000);
      await r(`document.getElementById('newProfile').click()`);
      await r(`(() => { const i = document.querySelector('.pf-name input'); i.value = 'Ana'; i.dispatchEvent(new Event('input')); const s = document.querySelector('.profile-form [name="silenceMs"]'); s.value = '1800'; s.dispatchEvent(new Event('input')); document.querySelector('.profile-form').requestSubmit(); })()`);
      await until(() => r(`!document.querySelector('.profile-form') && document.querySelectorAll('.profile').length === 1`), 3000);
      const file1 = readJson(profilesFile);
      await r(`document.getElementById('settingsClose').click()`);
      await r(`document.querySelector('.mic-prof[data-for-mic="0"]').click()`);
      await r(`[...document.querySelectorAll('.mic-menu .menu-item')].find((i) => i.textContent === 'Ana').click()`);
      await until(async () => (await rowsNow())[0]?.startsWith('AN|'), 3000);
      await sleep(300); // the models' state comes after the settings
      const focusAfterChoice = await r(`document.activeElement?.dataset?.forMic ?? document.activeElement?.tagName ?? ''`);
      const settings1 = readJson(real.settingsFile);
      await rw.reload();
      await until(async () => (await rowsNow())[0]?.startsWith('AN|'), 8000);
      const afterReload = await rowsNow();
      await r(`document.getElementById('openSettings').click()`);
      await r(`document.querySelector('.profile [data-act="delete"]').click()`);
      await r(`document.querySelector('.profile [data-act="confirm-delete"]').click()`);
      await until(async () => !(await rowsNow())[0]?.startsWith('AN|'), 3000);
      const afterDelete = await rowsNow();
      const file2 = readJson(profilesFile);
      const settings2 = readJson(real.settingsFile);
      rw.destroy();
      const ana = file1?.profiles?.[0];
      t.check('UI-PROF-08', 'the profiles end to end on a real server: Each mic its own, a new profile Ana with a 1.8 s pause from Settings, given to Mic 1 from its menu (the focus back on Mic 1\'s button, and still there once the server answered); profiles.json in the server\'s own folder has Ana (1800 ms, the room\'s model) and the settings file the mode and Mic 1\'s profile; after a reload Mic 1 still shows Ana; deleted, Mic 1 is back on the room\'s settings, in profiles.json and the settings file too',
        file1?.version === 1 && file1.profiles.length === 1 && ana?.name === 'Ana' && ana?.tuning.silenceMs === 1800 && ana?.model === null
          && settings1?.micMode === 'perMic' && settings1?.micProfiles?.[0] === ana?.id && focusAfterChoice === '0' && /^AN\|Ana · /.test(afterReload[0] ?? '')
          && /\|Room's settings · /.test(afterDelete[0] ?? '') && file2?.profiles?.length === 0 && settings2?.micProfiles?.[0] === null,
        `profiles.json ${JSON.stringify(file1?.profiles?.map((x) => ({ name: x.name, pause: x.tuning.silenceMs, model: x.model })))}; settings ${JSON.stringify({ mode: settings1?.micMode, mic1: settings1?.micProfiles?.[0] === ana?.id ? 'Ana' : settings1?.micProfiles?.[0] })}; focus after the choice ${focusAfterChoice || 'none'}; after the reload ${afterReload.join(' / ')}; after the delete ${afterDelete.join(' / ')}, ${file2?.profiles?.length} saved, Mic 1 ${settings2?.micProfiles?.[0]}`);
    }

    {
      // ---------- a speaker's calibration: the reading screens (#83, phase 2a), on a stand-in server ----------
      // A cue mic speaks when the test says so (window.__say: a tone the page hears as speech); the stand-in records what
      // the page saves. The page finds each sentence by the level, so the timings below are real seconds.
      const desk = await fakeServer();
      fakes.push(desk);
      const kw = newWindow(1280, 800);
      const k = (code: string) => js(code, kw);
      const calView = () => k(`(() => {
        const v = document.getElementById('calibrate');
        const q = (sel) => v.querySelector(sel);
        const sentence = q('[data-ref="sentence"]');
        const banner = q('[data-ref="banner"]');
        const active = document.activeElement;
        return {
          hidden: v.hidden, lang: v.lang, mainShown: getComputedStyle(document.querySelector('main')).display !== 'none',
          title: q('.cal-title')?.textContent ?? '', count: q('.cal-count')?.textContent ?? '', big: q('.cal-big')?.textContent ?? '',
          sentence: sentence?.textContent ?? '', id: sentence?.dataset.id ?? '', sentenceLang: sentence?.lang ?? '', live: sentence?.getAttribute('aria-live') ?? '',
          short: sentence?.classList.contains('short') ?? false, font: sentence ? parseFloat(getComputedStyle(sentence).fontSize) : 0,
          sameSentence: sentence ? (window.__sentence ??= sentence) === sentence : false,
          tag: q('.cal-lang')?.textContent ?? '', hint: q('.cal-hint')?.textContent ?? '',
          state: q('[data-ref="listen"]')?.dataset.state ?? '', stateText: q('[data-ref="state"]')?.textContent ?? '',
          banner: banner ? { title: banner.querySelector('strong').textContent, text: banner.querySelector('p').textContent, role: banner.getAttribute('role'), buttons: [...banner.querySelectorAll('button')].map((b) => b.textContent) } : null,
          check: q('[data-ref="check"]')?.textContent ?? '', intro: q('.cal-card > .cal-count')?.textContent ?? '',
          steps: [...v.querySelectorAll('.cal-steps li')].map((li) => (li.getAttribute('aria-current') === 'step' ? '>' : li.classList.contains('done') ? '+' : '') + li.textContent),
          acts: [...v.querySelectorAll('button[data-act]')].map((b) => b.dataset.act + (b.disabled ? ':off' : '')),
          keys: [...v.querySelectorAll('.cal-actions button')].map((b) => b.getAttribute('aria-keyshortcuts') ?? ''),
          mics: [...(q('[data-ref="micField"]')?.options ?? [])].map((o) => o.value), mic: q('[data-ref="micField"]')?.value ?? null,
          focus: v.contains(active) ? active.dataset.act ?? active.dataset.lang ?? active.dataset.ref ?? active.tagName : '',
          command: q('[data-ref="command"]')?.textContent ?? '', name: q('[data-ref="nameField"]')?.value ?? null,
          meter: q('[data-ref="meter"]')?.style.width ?? '', // set by each frame the page hears: '' until its mic sends audio
          // The analysis, the result and the saved screens (step 5 of the per-mic plan):
          work: [...v.querySelectorAll('[data-ref="work"] li')].map((li) => {
            const sub = li.querySelector('.cal-work-sub').textContent;
            const bar = li.querySelector('.cal-work-bar');
            return (li.getAttribute('aria-current') === 'step' ? '>' : li.className === 'done' ? '+' : '') + li.querySelector('.cal-work-text').textContent + (sub ? ' [' + sub + ']' : '') + (bar.hidden ? '' : ' ' + bar.getAttribute('aria-valuenow') + '%');
          }),
          anModel: q('[data-ref="anModel"]')?.textContent ?? '', lead: q('.cal-lead')?.textContent ?? '',
          who: q('[data-ref="who"]')?.textContent ?? '', progress: q('[data-ref="progress"]')?.getAttribute('aria-valuenow') ?? '',
          notes: [...v.querySelectorAll('[data-note]')].map((n) => n.dataset.note + ': ' + n.querySelector('strong').textContent),
          reasons: [...v.querySelectorAll('[data-reason]')].map((li) => li.dataset.reason + ' ' + li.querySelector('.cal-change').textContent + (li.querySelector('.cal-why') ? ' +why' : '')),
          facts: [...v.querySelectorAll('.cal-facts > div')].map((d) => d.querySelector('dt').textContent + ' ' + d.querySelector('dd').textContent),
          expanded: q('[data-act="details"]')?.getAttribute('aria-expanded') ?? '',
          details: [...v.querySelectorAll('[data-ref="details"] tr')].map((tr) => [...tr.children].map((c) => c.textContent).join('|')),
          measured: q('[data-ref="details"] .cal-hint')?.textContent ?? '',
          profile: q('[data-ref="profileField"]')?.value ?? null, invalid: q('[data-ref="profileField"]')?.getAttribute('aria-invalid') ?? '',
          profileError: q('[data-ref="profileError"]') && !q('[data-ref="profileError"]').hidden ? q('[data-ref="profileError"]').textContent : '',
          useMic: q('[data-ref="useMicField"]') ? { checked: q('[data-ref="useMicField"]').checked, label: q('[data-ref="useMicField"]').parentElement.textContent.trim() } : null,
          keep: q('[data-ref="keepField"]')?.checked ?? null,
          files: q('[data-ref="files"]')?.textContent ?? '', deleted: q('[data-ref="deleted"]')?.textContent ?? '', deletedRole: q('[data-ref="deleted"]')?.getAttribute('role') ?? '',
          alsoOwn: q('[data-ref="alsoOwn"]')?.textContent ?? '',
          asked: q('[data-ref="asked"]') ? { title: q('[data-ref="asked"] strong').textContent, text: q('[data-ref="asked"] p').textContent, role: q('[data-ref="asked"]').getAttribute('role'), buttons: [...q('[data-ref="asked"]').querySelectorAll('button')].map((b) => b.dataset.act + ' ' + b.textContent) } : null,
          saveLabel: q('[data-act="saveProfile"]')?.textContent ?? '',
        };
      })()`);
      const calWait = async (cond: (v: any) => boolean, ms = 8000) => {
        const t0 = Date.now();
        for (;;) {
          const v = await calView();
          if (cond(v) || Date.now() - t0 > ms) return v;
          await sleep(100);
        }
      };
      const act = (a: string) => k(`document.querySelector('#calibrate [data-act="${a}"]').click()`);
      /** A key pressed; with repeat, one of the keydowns a key held down sends after the first. */
      const calKey = (key: string, repeat = false) => k(`document.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, repeat: ${repeat}, bubbles: true }))`);
      const say = (sec: number) => k(`window.__say(${sec})`);
      /** Reads the sentence on screen (a tone of `sec`), then Space a moment after it: on to the next one. */
      const read = async (sec = 0.6) => {
        const id = (await calView()).id;
        await say(sec);
        await sleep(sec * 1000 + 700);
        await calKey(' ');
        return calWait((v) => v.id !== id || Boolean(v.banner), 3000);
      };
      const skip = async () => {
        const id = (await calView()).id;
        await calKey('s');
        return calWait((v) => v.id !== id || Boolean(v.banner), 3000);
      };
      const setField = (refName: string, value: string | boolean) => k(`(() => {
        const el = document.querySelector('#calibrate [data-ref="${refName}"]');
        if (el.type === 'checkbox') el.checked = ${JSON.stringify(value)}; else el.value = ${JSON.stringify(value)};
        el.dispatchEvent(new Event(el.tagName === 'INPUT' && el.type === 'text' ? 'input' : 'change', { bubbles: true }));
      })()`);

      /**
       * The reading screens of a stand-in, fresh, with the cue mic plugged in and chosen as the main page's Mic 1 (or as
       * the mics given); `search` opens it as the main page's mic menu would (?calibrate&mic=2).
       */
      const openCalibration = async (stand: FakeServer, { mics = [{ id: 'mic-cue', label: 'Reading mic' }], search = '?calibrate' } = {}) => {
        await kw.loadURL(`${stand.url}?calibrate`);
        await k(`localStorage.clear(); sessionStorage.clear(); (() => {
          const f = window.__fake;
          f.devices.push({ deviceId: 'mic-cue', label: 'Reading mic', groupId: 'g-q', audio: 'cue' });
          f.present.push('mic-cue');
          f.persist();
          localStorage.setItem('mics', ${JSON.stringify(JSON.stringify(mics))}); // the main page's mics
        })()`);
        await kw.loadURL(`${stand.url}${search}`);
      };
      /** Enter typed in the profile's name on the result. */
      const enterInProfile = () => k(`document.querySelector('#calibrate [data-ref="profileField"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`);
      await openCalibration(desk);
      let v = await calWait((x) => x.mics.includes('mic-cue') && x.acts.includes('start:off'));
      const first = v;
      await k(`document.querySelector('#calibrate [data-lang="en"]').click()`);
      const english = await calWait((x) => x.lang === 'en');
      await k(`document.querySelector('#calibrate [data-lang="ro"]').click()`);
      // The menu can list the mics before the page hears its mic (a slow computer, or a devicechange while it opens): a
      // voice before that is never heard. The meter moves with each frame the page gets, so speak once it has.
      const listening = await calWait((x) => x.lang === 'ro' && x.meter !== '', 8000);
      const openedFirst = (await k('window.__mics.map((m) => m.id)') as string[]).join(' ');
      await say(0.8);
      const heard = await calWait((x) => x.check.startsWith('Se aude clar'), 4000);
      await k(`window.__fake.silent = ['mic-b']`);
      await setField('micField', 'mic-b');
      const silent = await calWait((x) => x.check.startsWith('Niciun sunet'), 6000);
      // Two picks in a row, the second while the first mic still opens: the mic shown is the one recorded.
      await k(`(() => {
        const el = document.querySelector('#calibrate [data-ref="micField"]');
        for (const id of ['mic-a', 'mic-cue']) {
          el.value = id;
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      })()`);
      const lastOpened = async () => (await k('window.__mics.map((m) => m.id)') as string[]).slice(-2).join(' ');
      for (let i = 0; i < 30 && (await lastOpened()) !== 'mic-a mic-cue'; i++) await sleep(100);
      const picked = await lastOpened();
      await calWait((x) => x.mic === 'mic-cue' && !x.check.startsWith('Niciun') && x.meter !== '', 3000);
      await say(0.8);
      const pickedHeard = await calWait((x) => x.check.startsWith('Se aude clar'), 4000);
      await setField('nameField', 'Ana');
      await setField('mixedField', true);
      v = await calWait((x) => x.acts.includes('start') && x.intro.includes('4 minute'), 3000);
      await shot('cal-intro', kw);
      t.check('UI-PREP-02', 'Before you start (/?calibrate): the view instead of the transcript, in Romanian with lang="ro"; English changes every string and the lang; the mic menu lists the page\'s mics with the main page\'s Mic 1 chosen; the mic check says Heard clearly after a voice and No sound for a silent mic; a mic picked while another still opens is the one recorded; Start disabled until a name is typed; mixed adds about a minute',
        !first.hidden && !first.mainShown && first.lang === 'ro' && first.title === 'Calibrarea unei persoane' && first.mic === 'mic-cue'
          && ['', 'mic-a', 'mic-b', 'mic-c', 'mic-cue'].every((id) => first.mics.includes(id)) && first.acts.includes('start:off')
          && english.lang === 'en' && english.title === 'Calibrate a speaker' && english.acts.includes('start:off')
          && listening.meter !== '' && heard.check === 'Se aude clar la acest microfon.' && silent.check.startsWith('Niciun sunet de la acest microfon')
          && picked === 'mic-a mic-cue' && pickedHeard.mic === 'mic-cue' && pickedHeard.check === 'Se aude clar la acest microfon.'
          && v.lang === 'ro' && v.acts.includes('start') && v.intro === 'Calibrare · cam 4 minute',
        `${first.title} / ${english.title}; mics ${first.mics.join(' ')} (${first.mic}); opened ${openedFirst}, meter ${listening.meter || 'still'}, check: "${heard.check}", silent mic: "${silent.check.slice(0, 40)}…"; `
          + `mic-a then mic-cue at once: opened ${picked}, menu ${pickedHeard.mic}, "${pickedHeard.check}"; start ${first.acts.find((a) => a.startsWith('start'))} → ${v.acts.find((a) => a.startsWith('start'))}`);

      // The mixed box unticked and ticked again quickly, its first script answering last (1.4 s against 0.6 s): Start waits
      // for the script of the box as it is now, and the older answer (no mixed sentences) changes nothing.
      desk.scriptDelays.push(1400, 600);
      await k(`(() => {
        const el = document.querySelector('#calibrate [data-ref="mixedField"]');
        for (const on of [false, true]) {
          el.checked = on;
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      })()`);
      const loading = await calView();
      const loaded = await calWait((x) => x.acts.includes('start'), 1300);
      await sleep(Math.max(0, 1400 + 400 - 1300)); // past the older answer
      const afterStale = await calWait((x) => !x.acts.includes('start'), 900);
      t.check('UI-PREP-25', 'Start waits for the script the mixed box asks for: disabled while it loads, enabled once it came; ticking the box twice quickly, an older answer that comes last (the script without the mixed sentences) changes nothing',
        loading.acts.includes('start:off') && loaded.acts.includes('start') && afterStale.acts.includes('start') && afterStale.intro === 'Calibrare · cam 4 minute' && desk.scriptDelays.length === 0,
        `while loading: ${loading.acts.find((a) => a.startsWith('start'))}; once the newest came: ${loaded.acts.find((a) => a.startsWith('start'))}; after the older one: ${afterStale.acts.find((a) => a.startsWith('start'))}, "${afterStale.intro}"`);

      // The quiet part: someone speaks once (it starts again), then again (it runs out and is called noisy).
      await act('start');
      const quiet = await calWait((x) => x.title === 'Liniște, vă rog');
      await sleep(1600);
      await say(0.6);
      const restarted = await calWait((x) => x.banner?.title === 'Cineva a vorbit în partea de liniște', 3000);
      await sleep(1600);
      await say(0.6);
      const noisyAt = Date.now();
      const noisyView = await calWait((x) => x.banner?.title === 'E prea mult zgomot pentru o calibrare bună', 13000);
      const noisySec = (Date.now() - noisyAt) / 1000;
      await shot('cal-quiet-noisy', kw);
      t.check('UI-PREP-04', 'the quiet part: a 10 s count; a voice restarts it with "Someone spoke"; a second voice lets it run out into "Too noisy" with Try the quiet part again and Continue anyway',
        quiet.count === 'Liniște · 10 secunde' && quiet.steps[0] === '>Liniște' && restarted.banner?.role === 'status' && Number(restarted.big) >= 9
          && noisyView.banner?.buttons.join() === 'Reia partea de liniște,Continuă oricum' && noisySec > 6 && noisySec < 11,
        `${quiet.count}; after a voice: "${restarted.banner?.title}" at ${restarted.big} s left; second voice: "${noisyView.banner?.title}" ${noisySec.toFixed(1)} s later, ${noisyView.banner?.buttons.join(' / ')}`);

      // The sentences. R1 moves on by itself, 2 s after the voice.
      await act('anyway');
      const r1 = await calWait((x) => x.id === 'R1');
      const spokenAt = Date.now();
      await say(1.2);
      const hearing = await calWait((x) => x.state === 'speech', 2500);
      const gotIt = await calWait((x) => x.state === 'done', 3500);
      const r2 = await calWait((x) => x.id === 'R2', 6000);
      const movedAfter = (Date.now() - spokenAt) / 1000 - 1.2;
      await shot('cal-sentence', kw);
      // Read again: a slip on R2; then R pressed on R3 before speaking takes R2 again.
      await say(0.6);
      await sleep(1300);
      await calKey('r');
      const second = await calWait((x) => x.count.includes('a doua încercare'), 2000);
      await read(0.8);
      const r3 = await calWait((x) => x.id === 'R3', 2000);
      await calKey('r');
      const back = await calWait((x) => x.id === 'R2', 2000);
      await read(0.8);
      await read(0.8);
      const r4 = await calWait((x) => x.id === 'R4', 2000);
      await read(0.3);
      t.check('UI-PREP-05', 'the sentences one at a time (R1… of 20, Romanian, in one live region), the short replies larger; hearing the voice, then "Got it", and the next one about 2 s after the voice stops',
        r1.count === 'Propoziția 1 din 20' && r1.steps.slice(0, 2).join() === '+Liniște,>Propoziții' && r1.sentenceLang === 'ro' && r1.live === 'polite'
          && hearing.stateText === 'Vă aud' && gotIt.stateText === 'Gata · vine următoarea' && r2.id === 'R2' && r2.sameSentence && movedAfter > 1.6 && movedAfter < 3.6
          && r4.short && r4.sentence === 'Da.' && r4.font > 1.5 * r1.font,
        `${r1.count}; "${hearing.stateText}" → "${gotIt.stateText}" → R2 ${movedAfter.toFixed(1)} s after the voice; R4 "${r4.sentence}" at ${r4.font} px (R1 ${r1.font} px)`);
      t.check('UI-PREP-06', 'Read again (R): the sentence once more as "second try" with its hint; R on the next sentence before speaking goes back to the one before (what was dropped is checked in UI-PREP-12)',
        second.id === 'R2' && second.count === 'Propoziția 2 din 20 · a doua încercare' && second.hint.startsWith('Citiți-o din nou') && r3.id === 'R3'
          && back.id === 'R2' && back.count.endsWith('a doua încercare'),
        `${second.count}; from R3: ${back.id} (${back.count})`);

      // Skip, nothing heard, much too long.
      const r5 = await calWait((x) => x.id === 'R5', 2000);
      await say(0.6); // read, then skipped: its voice leaves the recording with its mark (UI-PREP-12)
      await sleep(900);
      await skip();
      const r6At = Date.now();
      const none = await calWait((x) => Boolean(x.banner), 12500);
      const noneSec = (Date.now() - r6At) / 1000;
      await sleep(1500);
      const stillR6 = await calView();
      await skip();
      await sleep(6000); // R7 waits 6 s before it is read: only the last 3 s of that quiet are kept (UI-PREP-12)
      for (let i = 0; i < 3; i++) await read(0.5); // R7, R8, R9
      const r10 = await calWait((x) => x.id === 'R10', 2000);
      const r10Said = Date.now();
      await say(5.5);
      const long = await calWait((x) => x.banner?.title?.startsWith('Propoziția 10') ?? false, 10000);
      await shot('cal-too-long', kw);
      // The banner comes about 4.5 s into the voice: It was fine once the voice is over, as a person would. Pressed while
      // it still plays, R10's mark ends before its voice does and the rest lands in R11 (UI-PREP-12 counts both).
      await sleep(r10Said + 5500 + 600 - Date.now());
      const fineAt = (Date.now() - r10Said) / 1000;
      await act('fine');
      const r11 = await calWait((x) => x.id === 'R11', 2000);
      // A key held down: the keydowns after the first (repeat) do nothing, so R11 stays, not skipped or taken back to R10.
      for (const key of [' ', 's', 'r', ' ', 'r']) await calKey(key, true);
      await sleep(300);
      const held = await calView();
      t.check('UI-PREP-07', 'Skip (S) after a voice moves on without a mark (and without the voice, UI-PREP-12); 10 s without a voice shows "I didn\'t hear this one" once and stays; a short reply read for 5.5 s asks, It was fine keeps it',
        r5.id === 'R5' && none.banner?.title === 'Nu am auzit această propoziție' && none.banner?.role === 'status' && noneSec >= 9.5 && noneSec < 12
          && stillR6.id === 'R6' && stillR6.banner?.title === none.banner?.title && r10.short
          && long.banner?.buttons.join() === 'A fost în regulă,Repetă' && long.focus === 'fine' && r11.id === 'R11',
        `nothing heard on R6: "${none.banner?.title}" after ${noneSec.toFixed(1)} s, still on ${stillR6.id}; R10: "${long.banner?.title}" (${long.banner?.buttons.join(' / ')}), focus on ${long.focus}, It was fine ${fineAt.toFixed(1)} s after the voice began`);

      // Pause (Esc) in R12, with a voice while paused; then the mic stops in R13.
      await read(0.5);
      await calWait((x) => x.id === 'R12', 2000);
      await say(0.4);
      await sleep(700);
      await calKey('Escape');
      const paused = await calWait((x) => x.banner?.title?.startsWith('Pauză') ?? false, 2000);
      await say(1);
      await sleep(2500);
      await act('continue');
      const resumed = await calWait((x) => x.id === 'R12' && !x.banner, 2000);
      await read(0.6);
      await calWait((x) => x.id === 'R13', 2000);
      await k(`(() => { const f = window.__fake; f.present = f.present.filter((x) => x !== 'mic-cue'); const t = f.tracks['mic-cue']; if (t && t.readyState === 'live') { t.stop(); t.dispatchEvent(new Event('ended')); } navigator.mediaDevices.dispatchEvent(new Event('devicechange')); })()`);
      const lost = await calWait((x) => x.banner?.title === 'Microfonul nu mai trimite sunet', 3000);
      await shot('cal-mic-lost', kw);
      await act('continue');
      const still = await calWait((x) => x.banner?.text?.startsWith('Microfonul tot nu') ?? false, 3000);
      await k(`(() => { const f = window.__fake; f.present.push('mic-cue'); navigator.mediaDevices.dispatchEvent(new Event('devicechange')); })()`);
      await act('continue');
      const back13 = await calWait((x) => x.id === 'R13' && !x.banner, 3000);
      await read(0.6);
      await read(0.5); // R14
      // R15, then R16's voice from the moment Space ends R15 (someone who reads on as they press it): the page ends R15's
      // mark at the audio it has, so that voice is R16's however close it comes (UI-PREP-12).
      await say(0.5);
      await sleep(1200);
      await k(`document.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true })); window.__say(0.5)`);
      await calWait((x) => x.id === 'R16', 2000);
      await sleep(1200);
      await calKey(' '); // R16 read
      await calWait((x) => x.id === 'R17', 3000);
      for (let i = 0; i < 4; i++) await skip(); // R17…R20
      t.check('UI-PREP-10', 'Esc pauses at the sentence on screen ("Paused at sentence 12 of 20", Continue focused) and nothing is recorded while paused (UI-PREP-12); a mic that stops pauses with its message as an alert; Continue says when it is still gone, and resumes at the same sentence once it is back',
        paused.banner?.title === 'Pauză la propoziția 12 din 20' && paused.banner?.buttons.join() === 'Continuă,De la început,Oprește calibrarea' && paused.focus === 'continue'
          && resumed.id === 'R12' && lost.banner?.role === 'alert' && lost.banner?.text.includes('la propoziția 13') && Boolean(still.banner) && back13.id === 'R13',
        `"${paused.banner?.title}" (${paused.banner?.buttons.join(' / ')}, focus ${paused.focus}); back at ${resumed.id}; mic gone: "${lost.banner?.title}" (${lost.banner?.role}); still gone: "${still.banner?.text.slice(0, 40)}…"; back at ${back13.id}`);

      // 14 sentences read: too few. Read the missing ones: R5 now, the rest skipped again.
      const short = await calWait((x) => x.banner?.title === 'Încă nu e destul pentru calibrare', 3000);
      await shot('cal-too-short', kw);
      await act('missed');
      const missed5 = await calWait((x) => x.id === 'R5', 2000);
      await read(0.6);
      for (let i = 0; i < 5; i++) await skip(); // R6, R17…R20
      const m1 = await calWait((x) => x.id === 'M1', 3000);
      t.check('UI-PREP-08', 'fewer than 15 sentences read: "Not enough to calibrate yet" with Read the missing 6 and Start over; reading them goes through only those, and at 15 the calibration goes on',
        short.banner?.text === 'S-au citit doar 14 propoziții (sunt necesare 15).' && short.banner?.buttons.join() === 'Citește cele 6 rămase,De la început'
          && missed5.count === 'Propoziția 5 din 20' && m1.id === 'M1',
        `"${short.banner?.text}" (${short.banner?.buttons.join(' / ')}); then ${missed5.id}, …, ${m1.id}`);

      // The mixed part: M1 and E1 read, the rest skipped.
      await read(0.6);
      for (let i = 0; i < 9; i++) await skip(); // M2…M10
      const e1 = await calWait((x) => x.id === 'E1', 2000);
      await read(0.6);
      for (let i = 0; i < 4; i++) await skip(); // E2…E5
      // The free talk: Finish only from 0:30, Enter before that does nothing, the part ends by itself at 1:00.
      const talk = await calWait((x) => x.title === 'Vorbiți liber un minut', 3000);
      await say(3);
      await calWait((x) => x.count.includes('0:28'), 32000);
      await calKey('Enter');
      await sleep(300);
      const before30 = await calView();
      const after30 = await calWait((x) => x.count.includes('0:31'), 5000);
      const talkAt = Date.now();
      // The analysis (step 5 of the per-mic plan): the talk ends and the page sends the recording to POST /calibrate. The
      // stand-in answers each analysis as its next plan says: a meeting is being recorded (409), then one that runs until
      // Cancel, another calibration being analysed (409), the model failing, the server failing (500), one that runs
      // until Esc, and last the result: personal settings, measured without a local model.
      const own = fakeSummary({
        verdict: 'own', pick: { vadThreshold: 0.35, silenceMs: 1100, minSpeechMs: 150 },
        counts: { room: { cut: 4, merged: 0, missed: 3, missedShort: 2, falseSegments: 1 }, pick: { cut: 1, merged: 0, missed: 1, missedShort: 0, falseSegments: 1 } },
        wer: { room: null, pick: null }, levels: { noiseDb: -52, speechDb: -40.5, speechAboveNoiseDb: 11.5 }, pauseP95Ms: 1300, model: null, transcribed: 0,
        findings: [{ code: 'own', missed: 2, cut: 3, merged: 0, werPoints: 0 }, { code: 'cloud-model' }, { code: 'quiet-voice', db: 12 }, { code: 'far', ids: ['R3', 'R9'] }, { code: 'short-unheard', n: 1 }, { code: 'pause-under-own', silenceMs: 1100, p95: 1300 }],
        far: ['R3', 'R9'],
      });
      const slow = fakeAnalysis({}, { model: 'Parakeet TDT 0.6B v3' }).slice(0, -1); // every line but the result
      desk.analysisPlans.push(
        { status: 409, body: { error: 'busy', message: 'A meeting is being recorded. Stop it first.' } },
        { lines: slow, gapMs: 700, open: true },
        { status: 409, body: { error: 'analysing', message: 'Another calibration is being analysed.' } },
        { lines: [slow[0], slow[1], { type: 'error', code: 'model', message: 'Parakeet stopped' }], gapMs: 50 },
        { lines: [slow[0], slow[1], { type: 'error', code: 'model-changed', message: 'The room\'s model was changed, so the analysis stopped.' }], gapMs: 50 },
        { status: 500, body: { error: 'failed', message: 'Disk full' } },
        { lines: slow.slice(0, 2), gapMs: 100, open: true },
        { lines: fakeAnalysis(own, { model: null, cloud: true }), gapMs: 500 },
      );
      const busy = await calWait((x) => x.banner?.title === 'Opriți mai întâi înregistrarea', 34000);
      const endedAfter = (Date.now() - talkAt) / 1000;
      t.check('UI-PREP-11', 'free talk: the prompt and a clock counting up; Finish disabled and Enter ignored before 0:30; the part ends by itself at 1:00',
        talk.count.startsWith('Vorbire liberă · 0:0') && talk.count.endsWith('din 1:00') && before30.acts.includes('finish:off') && before30.title === 'Vorbiți liber un minut'
          && after30.acts.includes('finish') && endedAfter > 26 && endedAfter < 33,
        `${talk.count}; at 0:28 ${before30.acts.find((a) => a.startsWith('finish'))}, at 0:31 ${after30.acts.find((a) => a.startsWith('finish'))}; ended ${endedAfter.toFixed(1)} s after 0:31`);
      t.check('UI-PREP-09', 'keyboard and screen readers: R, S, Space, Esc and Enter drove every step above, and a key held down (repeat) acts once; each action button names its key (aria-keyshortcuts); the current part is aria-current="step"; the sentence a polite live region, English ones lang="en"; failures are alerts; nothing behind the view shows',
        r2.keys.join() === 'R,S,Space' && held.id === 'R11' && held.count === 'Propoziția 11 din 20' && e1.sentenceLang === 'en' && e1.tag === 'Engleză' && m1.tag === 'Română cu cuvinte englezești' && m1.count === 'Mixte · 1 din 15'
          && m1.steps.includes('>Mixte') && e1.live === 'polite' && lost.banner?.role === 'alert' && !e1.mainShown,
        `keys ${r2.keys.join(' ')}; Space, S and R repeating on R11: ${held.count}; M1 "${m1.tag}" (${m1.count}), E1 lang=${e1.sentenceLang} "${e1.tag}"; steps ${m1.steps.join(' ')}`);

      // Try again: the waiting screen, each of its four steps as the progress comes, then Cancel.
      await act('analyse');
      const waiting = await calWait((x) => x.title === 'Analizăm înregistrarea' && x.anModel !== '', 3000);
      const replaying = await calWait((x) => x.work[1]?.startsWith('>') ?? false, 4000);
      const writing = await calWait((x) => x.work[2]?.includes('[30 din 60 de propoziții]') ?? false, 5000);
      const choosing = await calWait((x) => x.work[3]?.startsWith('>') ?? false, 5000);
      await sleep(300); // a frame painted since the change: capturePage gives the last one
      await shot('cal-analysing', kw);
      await act('cancelAnalysis');
      const cancelled = await calWait((x) => x.banner?.title === 'Analiză anulată', 3000);
      for (let i = 0; i < 30 && desk.analysesClosed() < 1; i++) await sleep(100);
      const closedByCancel = desk.analysesClosed();
      // Analyse again: another calibration is being analysed; the model fails; the server fails. Each keeps the recording.
      await act('analyse');
      const other = await calWait((x) => x.banner?.title === 'Se analizează altă calibrare', 3000);
      await act('analyse');
      const modelFailed = await calWait((x) => x.banner?.title === 'Modelul de vorbire nu mai funcționează', 3000);
      await act('analyse');
      const switchedModel = await calWait((x) => x.banner?.title === 'Modelul sălii a fost schimbat', 3000);
      await act('analyse');
      const failed = await calWait((x) => x.banner?.title === 'Analiza nu s-a încheiat', 3000);
      // Esc while it runs cancels it too.
      await act('analyse');
      await calWait((x) => x.title === 'Analizăm înregistrarea' && x.anModel !== '', 3000);
      await calKey('Escape');
      const escaped = await calWait((x) => x.banner?.title === 'Analiză anulată', 3000);
      for (let i = 0; i < 30 && desk.analysesClosed() < 2; i++) await sleep(100);
      const closedByEsc = desk.analysesClosed();
      // The result: personal settings, measured without a local model (the room's model is a cloud one).
      await act('analyse');
      const onCloud = await calWait((x) => x.anModel.startsWith('Modelul folosit trimite'), 3000);
      const ownResult = await calWait((x) => x.title === 'Ana primește setări proprii', 8000);
      await sleep(300); // a frame painted since the change: capturePage gives the last one
      await shot('cal-result-own', kw);
      await k(`document.querySelector('#calibrate [data-act="details"]').focus()`); // as a click or Tab would: it keeps the focus when the details open
      await act('details');
      const details = await calWait((x) => x.expanded === 'true', 2000);
      await sleep(300); // a frame painted since the change: capturePage gives the last one
      await shot('cal-result-details', kw);
      const work = (v) => v.work.map((w) => w.replace(/ \[.*$/, '').replace(/ \d+%$/, '')).join(' / ');
      t.check('UI-PREP-13', 'the analysis\'s waiting screen: Result the current part, the title focused, the model named ("with Parakeet…, on this computer"); four steps, each current in turn as the server\'s progress comes (measuring, trying 297 settings, writing out with "30 of 60 sentences" and its bar, choosing); Cancel closes the request ("Analysis cancelled", the recording kept, Analyse again focused); Esc while it runs does the same',
        waiting.focus === 'anTitle' && waiting.count === 'Analiză' && waiting.steps.at(-1) === '>Rezultat' && waiting.steps.slice(0, -1).every((x) => x.startsWith('+'))
          && waiting.anModel === 'Cu Parakeet TDT 0.6B v3, pe acest calculator. Nu se trimite nimic nicăieri.' && waiting.hint === 'De obicei durează sub un minut. Ana poate lăsa microfonul.' && waiting.acts.includes('cancelAnalysis') && !waiting.acts.includes('pause')
          && waiting.work[0].startsWith('>Măsurăm') && waiting.work.slice(1).every((w) => !/^[>+]/.test(w))
          && replaying.work[0].startsWith('+') && replaying.work[1] === '>Încercăm 297 de setări de detectare a vorbirii'
          && writing.work[1].startsWith('+') && writing.work[2] === '>Transcriem propozițiile cu cele mai bune setări [30 din 60 de propoziții] 50%'
          && choosing.work[2].startsWith('+') && choosing.work[3] === '>Alegem setările' && choosing.focus === 'anTitle'
          && cancelled.banner?.buttons.join() === 'Analizează din nou,Renunță' && cancelled.banner?.role === 'status' && cancelled.focus === 'analyse' && closedByCancel === 1
          && escaped.banner?.title === 'Analiză anulată' && closedByEsc === 2,
        `"${waiting.title}" (focus ${waiting.focus}, then ${choosing.focus}), parts ${waiting.steps.join(' ')}; "${waiting.hint}" "${waiting.anModel}"; steps: ${work(waiting)} → ${work(replaying)} → ${writing.work[2]} → ${work(choosing)}; Cancel: "${cancelled.banner?.title}" (${cancelled.banner?.buttons.join(' / ')}, focus ${cancelled.focus}), ${closedByCancel} closed; Esc: "${escaped.banner?.title}", ${closedByEsc} closed`);
      t.check('UI-PREP-16', 'what stops an analysis, each keeping the recording (sent again whole by Try again or Analyse again, UI-PREP-12): another calibration being analysed (409) "Another calibration is being analysed" with Try again; the model failing mid-way (an error line) "The speech model stopped working" with its message; the room\'s model changed mid-way (model-changed) "The room\'s model was changed" in the page\'s words (a status: no failure), Analyse again; the server failing (500) "The analysis didn\'t finish" with its message; failures as alerts, the first button focused',
        other.banner?.buttons[0] === 'Încearcă din nou' && other.banner?.role === 'status' && other.focus === 'analyse'
          && modelFailed.banner?.text.includes('\u201eParakeet stopped\u201d') && modelFailed.banner?.role === 'alert' && modelFailed.banner?.buttons[0] === 'Analizează din nou' && modelFailed.focus === 'analyse'
          && failed.banner?.text.includes('\u201eDisk full\u201d') && failed.banner?.role === 'alert' && failed.focus === 'analyse'
          && switchedModel.banner?.text === 'Analiza transcrie propozițiile doar cu modelul cu care a început, așa că s-a oprit. Înregistrarea e încă aici: analizați-o din nou.' && switchedModel.banner?.role === 'status'
          && switchedModel.banner?.buttons.join() === 'Analizează din nou,Oprește calibrarea' && switchedModel.focus === 'analyse',
        `"${other.banner?.title}" (${other.banner?.role}; ${other.banner?.buttons.join(' / ')}); "${modelFailed.banner?.title}": ${modelFailed.banner?.text} (${modelFailed.banner?.role}); "${switchedModel.banner?.title}": ${switchedModel.banner?.text} (${switchedModel.banner?.role}; ${switchedModel.banner?.buttons.join(' / ')}); "${failed.banner?.title}": ${failed.banner?.text} (${failed.banner?.role})`);
      t.check('UI-PREP-15', 'the result "Ana gets personal settings": the waiting screen said words are not measured with the cloud model and step 3 said why; the title focused; each saving with its reason and before → after (sentences cut in two 4 → 1, short replies 1 of 3 → 3 of 3; nothing for what did not get better); the notes: words not measured (the cloud model), the voice only 12 dB above the noise, sentences 3 and 9 not matching, one short reply never heard, pauses that may still cut; Details shows both settings side by side and what was measured',
        onCloud.work[2] === 'Cuvintele nu se transcriu: alegerea se face doar după numărători' && ownResult.focus === 'resultTitle' && ownResult.lead === 'Cu ele, Ana se aude mai bine decât cu setările sălii:'
          && ownResult.reasons.join() === 'cut 4 \u2192 1 +why,short 1 din 3 \u2192 3 din 3 +why' && ownResult.facts.length === 0 && ownResult.progress === '100' && ownResult.steps.at(-1) === '>Rezultat'
          && ownResult.notes.join('|') === 'cloud-model: Precizia cuvintelor nu a fost măsurată|quiet-voice: Vocea e doar cu 12 dB peste zgomotul de fond al microfonului|far: Propozițiile 3 și 9 nu se potrivesc cu ce s-a citit|short-unheard: Un răspuns scurt nu s-a auzit cu nicio setare|pause-under-own: Unele pauze pot încă tăia o propoziție'
          && ownResult.expanded === 'false' && ownResult.details.length === 0
          && details.details.join('/') === '|Setările sălii|Setări proprii/Pragul vocii|0,50|0,35/Pauza care încheie propoziția|0,7 s|1,1 s/Cea mai scurtă vorbire|0,25 s|0,15 s/Propoziții tăiate în două|4|1/Propoziții lipite|0|0/Propoziții pierdute (răspunsuri scurte)|3 (2)|1 (0)/Rânduri fără vorbire|1|1/Rata erorilor de cuvinte (WER)|\u2013|\u2013'
          && details.measured === 'Zgomot \u221252 dBFS \u00b7 vocea cu 12 dB peste el \u00b7 2,4 cuvinte pe secundă \u00b7 pauze în propoziție: 95 % sub 1,3 s \u00b7 297 de setări încercate.' && details.focus === 'details',
        `waiting: step 3 "${onCloud.work[2]}"; "${ownResult.title}" (focus ${ownResult.focus}); reasons ${ownResult.reasons.join(', ')}; notes ${ownResult.notes.join(' | ')}; details ${details.details.join(' / ')} (focus ${details.focus}); "${details.measured}"`);

      // Save as a profile: the name starts as the person's; no name is caught on the page; a name taken is refused by the
      // server, and nothing is kept although Keep is ticked (the recording goes once the profile is saved); Use on Mic 1
      // unticked; Enter in the name saves. The server cannot keep the recording (500): it is still on the page, and Try
      // again keeps it (the stand-in answers 200 then).
      const sends = () => desk.posts.length + desk.profilePosts.length;
      const form = ownResult;
      await setField('profileField', '  ');
      await act('saveProfile');
      const noName = await calWait((x) => x.profileError !== '', 2000);
      const sentNoName = sends();
      await setField('profileField', 'Ana');
      await setField('keepField', true);
      desk.profileAnswers.push({ status: 400, body: { error: 'name-taken', message: 'A profile named "Ana" is already saved.' } });
      await act('saveProfile');
      const taken = await calWait((x) => x.profileError.startsWith('Un profil numit'), 4000);
      const [keptAtRefusal, askedAtRefusal] = [desk.posts.length, desk.profilePosts.length];
      await setField('profileField', 'Ana (sala mare)');
      await setField('useMicField', false);
      desk.answers.push({ status: 500, body: { error: 'failed', message: 'Disk full' } });
      await enterInProfile();
      const savedOwn = await calWait((x) => x.banner?.title === 'Profil salvat: Ana (sala mare)', 4000);
      await act('keepAgain');
      const keptOwn = await calWait((x) => x.command !== '', 4000);
      await sleep(300); // a frame painted since the change: capturePage gives the last one
      await shot('cal-saved', kw);
      await act('copy');
      await sleep(200);
      const copied = await k('window.__clipboard');
      const [first_, second_] = desk.profilePosts;
      const calibrationSent = { at: own.at, mic: 0, noiseDb: -52, speechAboveNoiseDb: 11.5, verdict: 'own', model: null };
      t.check('UI-PREP-19', 'Save profile: the name starts as the person\'s (Ana), Use it on Mic 1 now ticked (the main page\'s Mic 1 is this mic); no name is caught on the page (nothing sent); a name the server refuses shows its message under the field (an alert, the field invalid and focused) and the result stays; Enter in the name saves; the post has the name, the picked settings, the mic (none when unticked) and the calibration (when, which mic, the levels, the verdict, no model); "Saved: Ana (sala mare)" says how to give it to a mic, Back to the app focused',
        form.profile === 'Ana' && form.useMic?.checked && form.useMic.label.startsWith('Folosește-l acum la microfonul 1') && form.keep === false
          && noName.profileError === 'Profilul are nevoie de un nume.' && sentNoName === 0
          && taken.profileError === 'Un profil numit \u201eAna\u201d e deja salvat. Alegeți alt nume.' && taken.invalid === 'true' && taken.focus === 'profileField' && taken.title === 'Ana primește setări proprii'
          && JSON.stringify(first_) === JSON.stringify({ name: 'Ana', settings: own.pick, mic: 0, calibration: calibrationSent })
          && JSON.stringify(second_) === JSON.stringify({ name: 'Ana (sala mare)', settings: own.pick, mic: null, calibration: calibrationSent }) && desk.profilePosts.length === 2
          && savedOwn.banner?.text === 'Dați profilul Ana (sala mare) unui microfon din butonul de lângă microfon sau din Setări \u203a Microfoane.' && savedOwn.focus === 'back'
          && savedOwn.steps.every((x) => x.startsWith('+')),
        `name "${form.profile}", ${form.useMic?.label} ${form.useMic?.checked ? 'ticked' : 'unticked'}; no name: "${noName.profileError}", ${sentNoName} sent; taken: "${taken.profileError}" (invalid ${taken.invalid}, focus ${taken.focus}); posts ${JSON.stringify(desk.profilePosts)}; "${savedOwn.banner?.title}": ${savedOwn.banner?.text} (focus ${savedOwn.focus})`);
      await act('another');
      const anotherOne = await calWait((x) => x.title === 'Calibrarea unei persoane', 3000);

      // What the page sent: the recording without the dropped tries, the marks, nothing on /ws.
      const posts = desk.analyses;
      const body = posts[0]?.body ?? Buffer.alloc(0);
      const samples = new Float32Array(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength - (body.byteLength % 4)));
      const sent: { id: string; start: number; end: number }[] = JSON.parse((posts[0]?.headers['x-marks'] as string) ?? '[]');
      // Where the tone is: runs of at least 3 frames of 32 ms above -40 dBFS, each narrowed to the tone's first and last
      // sample (|x| > 0.02; the hiss stays under 0.002), also looked for in the frame on either side, which a few of its
      // samples don't make loud. By whole frames a voice began up to 31 ms early, so one starting just after a mark ended
      // shared the mark's last frame and seemed to be in it (TESTING.md §12, 2026-12-18).
      const runs: { from: number; to: number }[] = []; // in samples
      for (let f = 0, from = -1; f <= samples.length / 512; f++) {
        let sum = 0;
        for (let i = f * 512; i < Math.min(samples.length, (f + 1) * 512); i++) sum += samples[i] * samples[i];
        const loud = f < samples.length / 512 && 10 * Math.log10(sum / 512 + 1e-12) > -40;
        if (loud && from < 0) from = f;
        if (!loud && from >= 0) {
          if (f - from >= 3) runs.push({ from: from * 512, to: f * 512 });
          from = -1;
        }
      }
      const tone = (i: number) => Math.abs(samples[i]) > 0.02;
      const islands: { start: number; end: number }[] = [];
      for (const [n, r] of runs.entries()) {
        let a = Math.max(r.from - 512, n ? Math.round(islands[n - 1].end * SR) : 0);
        while (a < r.to && !tone(a)) a++;
        let b = Math.min(r.to + 512, runs[n + 1]?.from ?? samples.length) - 1;
        while (b > a && !tone(b)) b--;
        islands.push({ start: a / SR, end: (b + 1) / SR });
      }
      // A mark's times are rounded to 1 ms: a voice within that of its edge is not in it.
      const holds = (m: { start: number; end: number }) => islands.filter((i) => i.start < m.end - 0.001 && i.end > m.start + 0.001);
      const read_ = sent.filter((m) => /^[RME]\d/.test(m.id));
      const fits = read_.map((m) => {
        const inside = holds(m);
        return inside.length === 1 && inside[0].start - m.start > -0.05 && inside[0].start - m.start < 0.65 && m.end - inside[0].end > -0.05 && m.end - inside[0].end < 2.1;
      });
      const misfits = read_.filter((_, i) => !fits[i]).map((m) => {
        const inside = holds(m);
        return `${m.id} ${m.start}–${m.end} around ${inside.map((i) => `${i.start.toFixed(4)}–${i.end.toFixed(4)}`).join(' + ') || 'no voice'}`;
      });
      const byId = Object.fromEntries(sent.map((m) => [m.id, m]));
      // R16's voice began with the Space that ended R15: how long after R15's mark it is.
      const onSpace = byId.R15 && islands.find((i) => i.end > byId.R15.end);
      const onSpaceMs = onSpace ? Math.round((onSpace.start - byId.R15.end) * 1000) : NaN;
      const order = 'S R1 R2 R3 R4 R7 R8 R9 R10 R11 R12 R13 R14 R15 R16 R5 M1 E1 F';
      t.check('UI-PREP-12', 'what the page sends: POST /calibrate to its own server when the talk ends, with mixed=1; 16 kHz mono Float32 holding each reading once (19 voices: not the first quiet-part voice, the slip, the try read again, the skipped reading, the paused voice); a sentence keeps at most 3 s of quiet before its voice (R7, after 6 s); X-Marks with ids and times only, each read mark around its voice (from 0.5 s before to 1 s after), also when the next voice starts with the Space that ends it (R15); nothing on /ws; a refused analysis (409, a meeting being recorded) says "Stop the recording first", and Try again, like each Analyse again after it (UI-PREP-13, UI-PREP-16), sends the same recording and marks',
        posts.length === 8 && posts.every((x) => x.body.equals(body) && x.query.mixed === '1' && x.headers['content-type'] === 'application/octet-stream' && x.headers['x-marks'] === posts[0].headers['x-marks'])
          && sent.map((m) => m.id).join(' ') === order && sent.every((m) => Object.keys(m).join() === 'id,start,end')
          && islands.length === 19 && fits.every(Boolean) && byId.S.start === 0 && Math.abs(byId.S.end - 10) < 0.2 && Math.abs(byId.F.end - byId.F.start - 60) < 0.3
          && byId.R12.start - byId.R11.end < 1.5 && byId.R7.start - byId.R4.end > 2 && byId.R7.start - byId.R4.end < 3.2 && desk.connections() === 0 && busy.banner?.buttons[0] === 'Încearcă din nou',
        `${posts.length} analyses, the same recording each time (${(samples.length / SR).toFixed(1)} s); marks ${sent.map((m) => m.id).join(' ')}; ${islands.length} voices; marks around their voice: ${fits.filter(Boolean).length}/${fits.length}${misfits.length ? ` (not: ${misfits.join(', ')})` : ''}; `
          + `R16's voice, begun with the Space that ended R15, ${onSpaceMs} ms after R15's end; `
          + `R11 end ${byId.R11?.end} → R12 start ${byId.R12?.start}; R4 end ${byId.R4?.end} → R7 start ${byId.R7?.start}; ${desk.connections()} WebSocket connections; busy: ${busy.banner?.buttons.join(' / ')}`);

      // The server's limit on a recording (GET /calibrate/script's maxSec): 16 s on this stand-in. The page stops 1 s
      // before it, in R2, sends nothing (the server would refuse it, 413) and starts again from Before you start.
      const tight = await fakeServer({ calibrationMaxSec: 16 });
      fakes.push(tight);
      await openCalibration(tight);
      await calWait((x) => x.mic === 'mic-cue' && x.acts.includes('start:off'));
      await setField('nameField', 'Ana');
      await calWait((x) => x.acts.includes('start'), 3000);
      await act('start');
      await calWait((x) => x.id === 'R1', 14000);
      await say(1.2);
      const limit = await calWait((x) => Boolean(x.banner), 8000);
      await shot('cal-too-long-recording', kw);
      await sleep(500);
      const postsAtLimit = tight.posts.length;
      await act('stop');
      const again = await calWait((x) => x.title === 'Calibrarea unei persoane', 3000);
      t.check('UI-PREP-24', 'a recording that reaches the server\'s limit (maxSec, 16 s on a stand-in): the page stops recording 1 s before it with "The recording is too long to save" (an alert) and Start again (focused), sends nothing, and Start again goes back to Before you start with the name kept',
        limit.banner?.title === 'Înregistrarea e prea lungă pentru a fi salvată' && limit.banner?.role === 'alert' && limit.banner?.buttons.join() === 'Reîncepe'
          && limit.focus === 'stop' && postsAtLimit === 0 && again.name === 'Ana' && again.acts.includes('start'),
        `"${limit.banner?.title}" (${limit.banner?.role}; ${limit.banner?.buttons.join(' / ')}, focus ${limit.focus}); ${postsAtLimit} saves; then "${again.title}", name ${again.name}`);

      // A Mic N page: the main page's "Calibrate Mic 2…" opens /?calibrate&mic=2, the cue mic being its Mic 2. The room's
      // settings suit Ion (15 of the 20 sentences read, no mixed part); the recording is not kept.
      const micDesk = await fakeServer();
      fakes.push(micDesk);
      await openCalibration(micDesk, { mics: [{ id: 'mic-a', label: 'Mic A' }, { id: 'mic-cue', label: 'Reading mic' }], search: '?calibrate&mic=2' });
      const micPage = await calWait((x) => x.mic === 'mic-cue' && x.acts.includes('start:off') && x.meter !== '', 8000);
      await setField('nameField', 'Ion');
      await calWait((x) => x.acts.includes('start'), 3000);
      await act('start');
      const quietPart = await calWait((x) => x.who !== '', 3000);
      await calWait((x) => x.id === 'R1', 14000);
      for (let i = 0; i < 15; i++) await read(0.6);
      for (let i = 0; i < 5; i++) await skip();
      const talkB = await calWait((x) => x.title === 'Vorbiți liber un minut', 4000);
      await say(2);
      await calWait((x) => x.count.includes('0:31'), 34000);
      const suits = {
        read: 15, shortRead: 2, wer: { room: 0.081, pick: 0.081 }, at: '2026-12-20T11:00:00.000Z',
        counts: { room: { cut: 1, merged: 0, missed: 1, missedShort: 1, falseSegments: 0 }, pick: { cut: 1, merged: 0, missed: 1, missedShort: 1, falseSegments: 0 } },
      };
      micDesk.analysisPlans.push({ lines: fakeAnalysis(suits), gapMs: 100 });
      await act('finish');
      const roomResult = await calWait((x) => x.title === 'Pentru Ion, setările sălii sunt potrivite', 8000);
      await sleep(300); // a frame painted since the change: capturePage gives the last one
      await shot('cal-result-room', kw);
      t.check('UI-PREP-14', 'the result "The room\'s settings suit Ion": the title focused, why nothing needs to change, and the facts in large numbers (13 / 15 sentences caught whole, 1 / 2 short replies heard, 8 in 100 words written wrong); no savings listed and no notes when nothing went wrong; the profile can still be saved (the room\'s settings under Ion\'s name)',
        roomResult.focus === 'resultTitle' && roomResult.lead === 'Nicio altă setare nu a fost mai bună pentru Ion, deci nu trebuie schimbat nimic.'
          && roomResult.facts.join('|') === '13 / 15 propoziții prinse întregi|1 / 2 răspunsuri scurte auzite|8 din 100 cuvinte scrise greșit'
          && roomResult.reasons.length === 0 && roomResult.notes.length === 0 && roomResult.profile === 'Ion' && roomResult.acts.includes('saveProfile') && roomResult.acts.includes('calAgain') && roomResult.acts.includes('discard'),
        `"${roomResult.title}" (focus ${roomResult.focus}): ${roomResult.lead}; facts ${roomResult.facts.join(' | ')}; ${roomResult.reasons.length} savings, ${roomResult.notes.length} notes; buttons ${roomResult.acts.join(' ')}`);

      // Keep ticked, and the server cannot keep it (500): the profile is saved on Mic 2 all the same, and the saved screen
      // says the recording was not kept. The answer names the profiles that are back on Mic 1 and Mic 3 (each mic its own
      // was turned on by this save); this page's main page has two mics, so only Mic 1's is said.
      await setField('keepField', true);
      micDesk.answers.push({ status: 500, body: { error: 'failed', message: 'Disk full' } });
      micDesk.profileAnswers.push({ status: 200, body: { id: 'p-ion', name: 'Ion', mic: 1, alsoOwn: [{ mic: 0, name: 'Maria' }, { mic: 2, name: 'Radu' }] } });
      await act('saveProfile');
      const savedRoom = await calWait((x) => x.banner?.title === 'Profil salvat: Ion', 4000);
      // The recording is still on the page, and Try again fails as well: it says so again, Try again still there (focused).
      micDesk.answers.push({ status: 500, body: { error: 'failed', message: 'Still full' } });
      await act('keepAgain');
      const failedAgain = await calWait((x) => x.deleted.includes('Still full'), 4000);
      // Calibrate another person while the next Try again waits (kept, the stand-in holding its answer until the next
      // calibration's quiet part has run 3 s): that answer is for the recording left, so the next calibration's recording
      // stays whole: its quiet part counts down to the sentences without starting again when the answer comes.
      let letGo = () => {};
      micDesk.answers.push({ status: 200, body: { wav: 'calibration/ion.wav', marks: 'calibration/ion.marks.json', command: 'npm run calibrate -- calibration/ion.wav --marks calibration/ion.marks.json' }, held: new Promise<void>((r) => (letGo = r)) });
      await act('keepAgain');
      const keepWaits = await calWait((x) => x.acts.includes('keepAgain:off'), 2000);
      await act('another');
      const nextOne = await calWait((x) => x.title === 'Calibrarea unei persoane' && x.acts.includes('start:off') && x.meter !== '', 8000);
      await setField('nameField', 'Ioana');
      await calWait((x) => x.acts.includes('start'), 3000);
      await act('start');
      const counts: number[] = [];
      let [quietAt, firstAt, answeredAt] = [0, 0, 0];
      for (const end = Date.now() + 18000; Date.now() < end;) {
        const x = await calView();
        if (x.id === 'R1') {
          firstAt = Date.now();
          break;
        }
        if (/^\d+$/.test(x.big)) {
          quietAt ||= Date.now();
          if (counts.at(-1) !== Number(x.big)) counts.push(Number(x.big));
          if (!answeredAt && Number(x.big) <= 7) {
            letGo();
            answeredAt = Date.now();
          }
        }
        await sleep(150);
      }
      letGo(); // never left waiting
      const keptMeanwhile = micDesk.posts.length;
      // Leaving: Esc (paused), Stop, then Cancel on Before you start (as Back to the app does).
      await calKey('Escape');
      await calWait((x) => x.acts.includes('stop'), 3000);
      await act('stop');
      await calWait((x) => x.acts.includes('cancel'), 3000);
      await act('cancel');
      let landed = '';
      for (let i = 0; i < 50 && landed !== '/'; i++) {
        await sleep(100);
        landed = await k('location.pathname + location.search').catch(() => '');
      }
      const mainShown = landed === '/' && await k(`document.getElementById('calibrate').hidden && getComputedStyle(document.querySelector('main')).display !== 'none'`).catch(() => false);
      const ion = micDesk.profilePosts[0];
      t.check('UI-PREP-17', 'a Mic N page (/?calibrate&mic=2, from the main page\'s Mic 2): its device chosen, and the top line "Mic 2 · Reading mic" through every part; on the result Use it on Mic 2 now is ticked, and the profile is sent with mic 1 (Mic 2) and the calibration\'s mic; "Saved: Ion" says Mic 2 uses it now, and which profiles came back on the other mics the main page has (Mic 1\'s, not Mic 3\'s); leaving (Cancel, as Back to the app) goes to the main page (no window opened it)',
        micPage.mic === 'mic-cue' && quietPart.who === 'Microfonul 2 \u00b7 Reading mic' && talkB.who === 'Microfonul 2 \u00b7 Reading mic' && roomResult.who === 'Microfonul 2 \u00b7 Reading mic'
          && roomResult.useMic?.checked && roomResult.useMic.label.startsWith('Folosește-l acum la microfonul 2')
          && JSON.stringify(ion) === JSON.stringify({ name: 'Ion', settings: { vadThreshold: 0.5, silenceMs: 700, minSpeechMs: 250 }, mic: 1, calibration: { at: suits.at, mic: 1, noiseDb: -61, speechAboveNoiseDb: 27, verdict: 'room', model: 'fake' } })
          && savedRoom.banner?.text === 'Microfonul 2 folosește acum profilul Ion, iar fiecare microfon are setările lui (Setări \u203a Microfoane).' && mainShown
          && savedRoom.alsoOwn === 'Fiecare microfon are acum setările lui, deci profilurile date înainte altor microfoane revin: microfonul 1 folosește Maria.',
        `mic ${micPage.mic}; top line "${quietPart.who}" / "${talkB.who}" / "${roomResult.who}"; ${roomResult.useMic?.label} ${roomResult.useMic?.checked ? 'ticked' : 'unticked'}; sent ${JSON.stringify(ion)}; "${savedRoom.banner?.title}": ${savedRoom.banner?.text} ${savedRoom.alsoOwn}; left: ${landed || 'stayed'}${mainShown ? ', the main page' : ''}`);
      t.check('UI-PREP-18', 'Keep the recording: unticked at first; ticked, Save sends the recording to POST /calibrate/recording (the same body and marks as the analysis, mixed=1, the name) once the profile is saved, never for a profile refused (a name taken); when the server cannot keep it (500), the profile is saved all the same and the saved screen says the recording was not kept and is still here (an alert), with Try again and no command; Try again keeps it (the same body and marks) and shows the command to analyse it and the two files, and Copy copies it; Try again failing as well says so with its message, Try again still there and focused; Calibrate another person while Try again waits: its answer (kept, let go 3 s into the next calibration\'s quiet part) changes nothing on the next calibration (its quiet part counts down without starting again, the recording left whole); the order of the saves: the refused profile, the profile, then each recording sent; unticked, nothing is kept and the saved screen says the recording was deleted (UI-PREP-26)',
        form.keep === false && keptAtRefusal === 0 && askedAtRefusal === 1 && desk.posts.length === 2
          && desk.posts.every((x) => x.body.equals(body) && x.headers['x-marks'] === posts[0].headers['x-marks'] && x.query.mixed === '1' && x.query.name === 'Ana')
          && savedOwn.deleted === 'Profilul e salvat, dar înregistrarea nu a putut fi păstrată: \u201eDisk full\u201d. E încă aici: încercați din nou sau ieșiți din acest ecran ca să o ștergeți.' && savedOwn.deletedRole === 'alert'
          && savedOwn.command === '' && !savedOwn.acts.includes('copy') && savedOwn.acts.includes('keepAgain')
          && keptOwn.command === 'npm run calibrate -- calibration/fake.wav --marks calibration/fake.marks.json' && keptOwn.files === 'calibration/fake.wav\ncalibration/fake.marks.json' && copied === keptOwn.command
          && keptOwn.deleted === '' && !keptOwn.acts.includes('keepAgain') && keptOwn.focus === 'back'
          && micDesk.profilePosts.length === 1 && savedRoom.deleted.includes('\u201eDisk full\u201d') && savedRoom.acts.includes('keepAgain')
          && failedAgain.deleted === 'Profilul e salvat, dar înregistrarea nu a putut fi păstrată: \u201eStill full\u201d. E încă aici: încercați din nou sau ieșiți din acest ecran ca să o ștergeți.' && failedAgain.deletedRole === 'alert'
          && failedAgain.acts.includes('keepAgain') && failedAgain.focus === 'keepAgain' && failedAgain.command === ''
          && keepWaits.acts.includes('another') && nextOne.name === '' && keptMeanwhile === 3 && micDesk.posts.every((x) => x.body.equals(micDesk.analyses[0]?.body ?? Buffer.alloc(1)))
          && quietAt > 0 && firstAt > 0 && answeredAt > quietAt + 2000 && answeredAt < firstAt - 3000
          && counts[0] >= 9 && counts.every((c, i) => !i || c < counts[i - 1]) && firstAt - quietAt < 12500
          && desk.saves.join() === 'profile,profile,recording,recording' && micDesk.saves.join() === 'profile,recording,recording,recording',
        `Ana: kept ${keptAtRefusal} with the refused profile; refused (500): "${savedOwn.deleted}" (${savedOwn.deletedRole || 'no role'}; ${savedOwn.acts.join(' ')}); Try again: "${keptOwn.command}" (focus ${keptOwn.focus}), ${desk.posts.length} sent (${desk.posts.every((x) => x.body.equals(body)) ? 'the analysed recording each' : 'another body'}, ${JSON.stringify(desk.posts[0]?.query)}); copied ${copied === keptOwn.command ? 'it' : JSON.stringify(copied)}; `
          + `Ion: ${micDesk.profilePosts.length} profile saved, "${savedRoom.deleted}"; Try again refused too: "${failedAgain.deleted}" (${failedAgain.deletedRole || 'no role'}, focus ${failedAgain.focus}); another person while Try again waits (${keepWaits.acts.join(' ')}): name "${nextOne.name}", the quiet part ${counts.join(' ')} over ${firstAt && quietAt ? firstAt - quietAt : '?'} ms, the late answer ${quietAt ? answeredAt - quietAt : '?'} ms into it; ${keptMeanwhile} recordings sent; saves in order: Ana ${desk.saves.join(' ')}, Ion ${micDesk.saves.join(' ')}`);
      t.check('UI-PREP-22', 'after a saved profile, Calibrate another person goes back to Before you start with the name empty, the mic open again',
        anotherOne.title === 'Calibrarea unei persoane' && anotherOne.name === '' && anotherOne.acts.includes('start:off'),
        `"${anotherOne.title}", name "${anotherOne.name}", ${anotherOne.acts.join(' ')}`);

      // The main page asks this window for another mic (its Calibrate Mic 3… while the window calibrates Mic 2: a message,
      // UI-PROF-12). Before anything is recorded the window offers to switch, and does (the address, the device, the top
      // line); once recording it only says to finish first, and the reading goes on. The profile goes to Mic 3; Keep left
      // unticked keeps nothing.
      const askDesk = await fakeServer();
      fakes.push(askDesk);
      await openCalibration(askDesk, { mics: [{ id: 'mic-a', label: 'Mic A' }, { id: 'mic-b', label: 'Mic B' }, { id: 'mic-cue', label: 'Reading mic' }], search: '?calibrate&mic=2' });
      const onMic2 = await calWait((x) => x.mic === 'mic-b' && x.acts.includes('start:off'), 8000);
      await setField('nameField', 'Radu');
      await k(`window.postMessage({ type: 'calibrate', mic: 1 }, location.origin)`); // Mic 2 again: nothing to ask
      await sleep(200);
      const sameMic = await calView();
      await k(`window.postMessage({ type: 'calibrate', mic: 2 }, location.origin)`);
      const offered = await calWait((x) => Boolean(x.asked), 3000);
      await sleep(300); // a frame painted since the change: capturePage gives the last one
      await shot('cal-asked-intro', kw);
      await act('switchMic');
      const switched = await calWait((x) => !x.asked && x.mic === 'mic-cue' && x.meter !== '', 8000);
      const switchedUrl = await k('location.search');
      await k(`window.postMessage({ type: 'calibrate', mic: 1 }, location.origin)`); // Mic 2 asked again, then this window's own
      const askedBack = await calWait((x) => Boolean(x.asked), 3000);
      await k(`window.postMessage({ type: 'calibrate', mic: 2 }, location.origin)`);
      const ownClears = await calWait((x) => !x.asked, 3000);
      await calWait((x) => x.acts.includes('start'), 3000);
      await act('start');
      const raduQuiet = await calWait((x) => x.who !== '', 3000);
      await calWait((x) => x.id === 'R1', 14000);
      await k(`window.postMessage({ type: 'calibrate', mic: 0 }, location.origin)`);
      const busyAsk = await calWait((x) => Boolean(x.asked), 3000);
      await shot('cal-asked-busy', kw);
      for (let i = 0; i < 15; i++) await read(0.6); // the notice stays; Space goes on reading
      const readOn = await calView();
      await act('stayMic');
      const dismissed = await calWait((x) => !x.asked, 2000);
      for (let i = 0; i < 5; i++) await skip();
      await calWait((x) => x.title === 'Vorbiți liber un minut', 4000);
      await say(2);
      await calWait((x) => x.count.includes('0:31'), 34000);
      askDesk.analysisPlans.push({ lines: fakeAnalysis(suits), gapMs: 50 });
      await act('finish');
      const raduResult = await calWait((x) => x.title === 'Pentru Radu, setările sălii sunt potrivite', 8000);
      await act('saveProfile');
      const savedRadu = await calWait((x) => x.banner?.title === 'Profil salvat: Radu', 4000);
      const radu = askDesk.profilePosts[0];
      // Asked for Mic 4 once the profile is saved: the calibration here is finished, so it offers to switch again. The main
      // page saved no device for Mic 4 (it has three mics here), so Mic 1's is chosen, as a ?mic=4 page starts.
      await k(`window.postMessage({ type: 'calibrate', mic: 3 }, location.origin)`);
      const doneAsk = await calWait((x) => Boolean(x.asked), 3000);
      await act('switchMic');
      const onMic4 = await calWait((x) => x.title === 'Calibrarea unei persoane' && !x.asked, 4000);
      const onMic4Url = await k('location.search');
      t.check('UI-PREP-26', 'the main page asks an open calibration window for another mic (a message): the same mic asks nothing; before anything is recorded, "Mic 3 asked for" (a status) offers Calibrate Mic 3 instead (focused) or Stay on Mic 2, and switching changes the address to ?calibrate&mic=3, the device to Mic 3\'s and the top line, the name kept; a notice for another mic goes when the window\'s own is asked for; while recording, it says to finish here first (no switch offered, the focus left alone) and Space goes on through the sentences; OK closes it; the profile is sent for Mic 3 (mic 2, the calibration\'s mic too); Keep left unticked, nothing is kept and the saved screen says the recording was deleted; asked for Mic 4 once saved, it says the calibration on Mic 3 is finished and switching starts again on Mic 4 (?calibrate&mic=4, the name empty) with Mic 1\'s device, the main page having saved none for Mic 4',
        onMic2.mic === 'mic-b' && !sameMic.asked && offered.asked?.title === 'S-a cerut microfonul 3' && offered.asked.role === 'status'
          && offered.asked.text === 'Fereastra aceasta e pentru Microfonul 2 și încă nu s-a înregistrat nimic.' && offered.asked.buttons.join('|') === 'switchMic Calibrați microfonul 3|stayMic Rămâneți la Microfonul 2' && offered.focus === 'switchMic'
          && switchedUrl === '?calibrate&mic=3' && switched.mic === 'mic-cue' && raduQuiet.who === 'Microfonul 3 \u00b7 Reading mic' && raduResult.who === 'Microfonul 3 \u00b7 Reading mic' && switched.name === 'Radu'
          && busyAsk.asked?.title === 'S-a cerut microfonul 1' && busyAsk.asked.buttons.join('|') === 'stayMic Bine' && busyAsk.asked.text === 'Fereastra aceasta calibrează Microfonul 3. Terminați aici sau închideți fereastra, apoi alegeți din nou \u201eCalibrate Mic 1\u2026\u201d.' && busyAsk.focus === ''
          && readOn.id === 'R16' && Boolean(readOn.asked) && !dismissed.asked
          && raduResult.useMic?.label.startsWith('Folosește-l acum la microfonul 3') && radu?.mic === 2 && radu?.calibration?.mic === 2
          && askDesk.posts.length === 0 && savedRadu.deleted === 'Înregistrarea a fost ștearsă.' && savedRadu.deletedRole === '' && savedRadu.command === '' && !savedRadu.acts.includes('copy')
          && askedBack.asked?.title === 'S-a cerut microfonul 2' && !ownClears.asked
          && doneAsk.asked?.text === 'Calibrarea pe Microfonul 3 s-a încheiat.' && doneAsk.asked.buttons.join('|') === 'switchMic Calibrați microfonul 4|stayMic Bine' && doneAsk.focus === 'switchMic'
          && onMic4Url === '?calibrate&mic=4' && onMic4.mic === 'mic-a' && onMic4.name === '',
        `on ${onMic2.mic}; the same mic: ${sameMic.asked ? 'asked' : 'nothing'}; "${offered.asked?.title}" (${offered.asked?.role}): ${offered.asked?.text} [${offered.asked?.buttons.join(' / ')}], focus ${offered.focus}; switched: ${switchedUrl}, ${switched.mic}, "${raduQuiet.who}" / "${raduResult.who}", name ${switched.name}; `
          + `recording: "${busyAsk.asked?.title}": ${busyAsk.asked?.text} [${busyAsk.asked?.buttons.join(' / ')}], focus ${busyAsk.focus || 'none'}; read on to ${readOn.id}, then ${dismissed.asked ? 'still shown' : 'closed'}; sent mic ${radu?.mic} (calibration ${radu?.calibration?.mic}); ${askDesk.posts.length} kept, "${savedRadu.deleted}"; Mic 2 asked again: "${askedBack.asked?.title}", then its own: ${ownClears.asked ? 'still shown' : 'gone'}; asked once saved: ${doneAsk.asked?.text} [${doneAsk.asked?.buttons.join(' / ')}], then ${onMic4Url}, ${onMic4.mic}, name "${onMic4.name}"`);
      kw.destroy();
    }

    server = await serve();
    // ---------- one mic: the page as before ----------
    let s = await open();
    t.check('UI-LOAD-01', 'the page loads ready, with the model menu filled', s.status === 'ready' && s.models.length >= 1, `${s.models.length} models`);
    t.check('UI-MIC-01', 'at first: Mic 1\'s menu and one free slot after it that offers "Add a microphone" (not chosen: none); one unlabeled meter',
      s.fields.length === 2 && s.fields[0].name === 'Mic 1' && s.fields[1].value === 'none' && s.fields[1].text === 'Add a microphone' && s.levels.length === 1 && !s.levels[0].who, s.fields.map((f) => `${f.name}=${f.text}`).join(', '));
    t.check('UI-MIC-02', 'the mic behind "System default" (Mic 1) is greyed out in Mic 2', s.fields[1].options.includes('mic-a:off') && s.fields[1].options.includes('mic-b'), s.fields[1].options.join(' '));
    const invites = () => js(`(() => { const p = document.getElementById('empty'); return p.offsetParent ? p.innerText.trim() : ''; })()`) as Promise<string>;
    const invited = [await invites()];
    await click('toggle');
    for (let i = 0; i < 40 && (await invites()) === invited[0]; i++) await sleep(50);
    invited.push(await invites());
    s = await waitFor((x) => finals(x).length >= 1);
    t.check('UI-1MIC-01', 'one mic: text appears without mic labels or colours', finals(s).length >= 1 && finals(s).every((l) => !l.mic && !l.who), finals(s).map((l) => l.text.slice(0, 30)).join(' | '));
    await click('toggle');
    await sleep(800);
    await click('copy');
    await sleep(200);
    t.check('UI-1MIC-02', 'one mic: Copy gives plain lines', !/^Mic \d: /m.test(await js('window.__clipboard ?? ""')) && (await js('window.__clipboard ?? ""')).length > 10);
    await click('clear');
    s = await state();
    t.check('UI-TX-01', 'Clear empties the transcript and disables Copy', s.lines.length === 0 && s.copyDisabled && !s.file);
    invited.push(await invites());
    t.check('UI-1MIC-03', 'the empty transcript asks for Start only until it is pressed: then it says that it listens, and after Stop and Clear it asks again',
      invited[0].startsWith('Press Start and talk.') && invited[1].startsWith('Listening…') && !invited[1].includes('Press Start') && invited[2] === invited[0], invited.map((w) => w.slice(0, 24)).join(' | '));
    // Steady live text (#26): a box like Save audio, on by default, sent to the server and remembered.
    const steadyDefault = await js(`document.getElementById('steadyLive').checked`);
    await js(`window.__sent = []; { const send = WebSocket.prototype.send; WebSocket.prototype.send = function (d) { if (typeof d === 'string') window.__sent.push(JSON.parse(d)); return send.call(this, d); }; } true`);
    await click('steadyLive');
    const told = await js(`window.__sent.filter((m) => m.type === 'options')`);
    await win.loadURL(`http://127.0.0.1:${server.port}/`);
    await waitFor((x) => x.status === 'ready', 5000);
    const steadyAfter = await js(`({ checked: document.getElementById('steadyLive').checked, saved: localStorage.getItem('steadyLive') })`);
    t.check('UI-STEADY-01', 'Steady live text: ticked by default; unticking tells the server and is remembered across a reload',
      steadyDefault && told.some((m) => m.steadyLive === false) && !steadyAfter.checked && steadyAfter.saved === 'false',
      `default ${steadyDefault ? 'ticked' : 'unticked'}; sent ${JSON.stringify(told)}; after a reload ${steadyAfter.checked ? 'ticked' : 'unticked'}, saved ${steadyAfter.saved}`);
    s = await open(); // the default again (open() clears the saved choices)
    await click('toggle'); // A's sentence is 6.8 s long
    await sleep(3000);
    const before = finals(await state()).length;
    await click('toggle');
    s = await waitFor((x) => finals(x).length > before, 10000);
    t.check('UI-1MIC-04', 'Stop in the middle of a sentence: what was said until then is written, not kept back until the next Start',
      before === 0 && !s.recording && finals(s).length === 1, `${finals(s).length} lines: ${finals(s).map((l) => l.text.slice(0, 40)).join(' | ')}`);
    // Clear is told to the server too: what is said next goes into a file of its own.
    const saved = () => Object.fromEntries(fs.readdirSync(server.transcripts).filter((f) => f.endsWith('.txt')).map((f) => [f, fs.readFileSync(path.join(server.transcripts, f), 'utf8')]));
    const kept = saved();
    await click('clear');
    await click('toggle');
    await sleep(3000);
    await click('toggle');
    s = await waitFor((x) => finals(x).length > 0 && x.file, 10000);
    const now = saved();
    const fresh = Object.keys(now).filter((f) => !(f in kept));
    t.check('UI-TX-08', 'Clear, then another recording: it goes into a new file, named at the foot of the page; the file from before stays as it was',
      fresh.length === 1 && s.file.includes(fresh[0]) && Object.entries(kept).every(([f, text]) => now[f] === text), `${Object.keys(kept).length} files before, ${fresh.length} new; the page: "${s.file}"`);
    s = await open();

    // ---------- two mics ----------
    await pick(1, 'mic-b');
    s = await state();
    t.check('UI-MIC-03', 'choosing Mic 2: coloured dots, two labelled meters, the separation slider is enabled',
      s.fields[0].dot === '1' && s.fields[1].dot === '2' && s.levels.map((l) => l.who).join() === 'Mic 1,Mic 2' && s.separation === false);
    // No caption window or projector view is open yet: count the captions the page sends anyway (UI-PROJ-04).
    await js(tapCaptions);
    await click('toggle');
    s = await waitFor((x) => x.levels.every((l) => l.width > 0), 5000);
    t.check('UI-MIC-04', 'both meters move while recording', s.levels.every((l) => l.width > 0), s.levels.map((l) => `${l.who} ${l.width.toFixed(0)}%`).join(', '));
    s = await waitFor((x) => x.lines.some((l) => l.partial && l.mic === '1') && x.lines.some((l) => l.partial && l.mic === '2'), 9000); // steady live text: a word shows from a mic's second guess
    // The design of 2026-12-19: live text is grey whoever speaks, and the mic's colour is on its label and its caret
    // (before, the live text itself had the mic's colour, dimmed). A final line has its mic's colour (UI-TX-03).
    const liveLines = s.lines.filter((l) => l.partial);
    const liveGrey = `rgb(${[1, 3, 5].map((i) => parseInt(s.liveGrey.slice(i, i + 2), 16)).join(', ')})`;
    t.check('UI-TX-02', 'live text from both mics at once: grey whoever speaks (the theme\'s live-text colour), each line\'s mic label and caret in its mic\'s colour, the two mics\' colours different',
      liveLines.some((l) => l.mic === '1') && liveLines.some((l) => l.mic === '2') && liveLines.every((l) => l.color === liveGrey && l.caret === l.label && l.label !== liveGrey)
        && new Set(liveLines.map((l) => l.label)).size === 2,
      `live text ${[...new Set(liveLines.map((l) => l.color))].join(' / ')} (the theme's: ${liveGrey}); labels ${liveLines.map((l) => `Mic ${l.mic} ${l.label}`).join(', ')}; carets ${liveLines.map((l) => l.caret).join(', ')}`);
    await shot('two-mics-live');
    s = await waitFor((x) => finals(x).length >= 3 && !x.lines.some((l) => l.partial), 20000);
    t.check('UI-TX-03', 'final lines say which mic heard them and are coloured per mic',
      finals(s).every((l) => l.who === `Mic ${l.mic}` && l.color === l.label) && new Set(finals(s).map((l) => l.mic)).size === 2 && new Set(finals(s).map((l) => l.color)).size === 2,
      finals(s).map((l) => `${l.who} ${l.color}: ${l.text.slice(0, 20)}`).join(' | '));
    t.check('UI-TX-04', 'lines spoken at the same time are marked ⇄', finals(s).filter((l) => l.overlap).length >= 2);
    await shot('two-mics-final');
    await click('toggle');
    await sleep(800);
    await click('copy');
    await click('download');
    await sleep(300);
    const clip = await js('window.__clipboard ?? ""');
    const down = await js('window.__download ?? ""');
    t.check('UI-TX-05', 'Copy has "Mic N:" lines; Download has "[mm:ss] Mic N:" lines',
      clip.split('\n').every((l) => /^Mic [12]: /.test(l)) && down.trim().split('\n').every((l) => /^\[\d\d:\d\d\] Mic [12]: /.test(l)), JSON.stringify(down.slice(0, 70)));

    // ---------- projector and caption window ----------
    const unwatched = await js('window.__captions');
    const captions = newWindow(1000, 600);
    await captions.loadURL(`http://127.0.0.1:${server.port}/?display`);
    await sleep(600);
    const cap = await js(`[...document.querySelectorAll('.stage-line')].map((l) => (l.dataset.mic ?? '-') + ':' + l.textContent.slice(0, 12))`, captions);
    t.check('UI-PROJ-01', 'the caption window shows the lines in their mic colours', cap.some((c) => c.startsWith('1:')) && cap.some((c) => c.startsWith('2:')), cap.join(' | '));
    const watched = await js('window.__captions');
    t.check('UI-PROJ-04', 'no captions are sent while no caption window or projector view is open; a caption window that opens gets them at once',
      unwatched === 0 && watched > 0, `${unwatched} caption updates during the recording, ${watched} once a caption window opened`);
    await shot('caption-window', captions);
    captions.destroy();
    await click('projector');
    await sleep(500);
    const stage = () => js(`({ hidden: document.getElementById('stage').hidden, theme: document.documentElement.dataset.theme, size: getComputedStyle(document.getElementById('stage')).getPropertyValue('--stage-size').trim(), lines: document.querySelector('[data-action="lines"]').textContent, mics: [...document.querySelectorAll('.stage-line')].map((l) => l.dataset.mic ?? '-') })`);
    const p0 = await stage();
    await key('t');
    await key('+');
    await key('l');
    const p1 = await stage();
    const shown = () => js(`document.querySelectorAll('.stage-line:not(.placeholder)').length`);
    const four = await shown();
    await key('l');
    await key('l'); // after 5 comes 1
    const [fewest, last] = [(await stage()).lines, await shown()];
    t.check('UI-PROJ-08', 'projector: as many sentences are shown as L says',
      fewest === '1 line' && last === 1 && four === Math.min(4, finals(s).length), `${p1.lines}: ${four} of ${finals(s).length}; ${fewest}: ${last}`);
    t.check('UI-PROJ-02', 'projector: coloured lines; T changes the theme, + text size, L number of sentences',
      !p0.hidden && p0.mics.includes('1') && p0.mics.includes('2') && p1.theme !== p0.theme && p1.size !== p0.size && p1.lines !== p0.lines, `${p0.theme}→${p1.theme}, ${p0.size}→${p1.size}, ${p0.lines}→${p1.lines}`);
    await shot('projector');
    // What Tab could reach: Tab went to the covered page's buttons, and from its menus Esc closed nothing.
    const reached = await js(`[...document.querySelectorAll('button, select, input, [tabindex="0"]')].filter((el) => { el.focus(); return document.activeElement === el; }).map((el) => el.closest('#stage') ? 'projector' : el.id || el.className)`);
    await js(`document.activeElement.blur()`);
    await key('Escape');
    await sleep(300);
    t.check('UI-PROJ-03', 'Esc leaves the projector view', (await stage()).hidden);
    const focusable = await js(`(() => { document.getElementById('projector').focus(); return document.activeElement.id; })()`);
    t.check('UI-PROJ-07', 'the page under the open projector takes no keys: Tab reaches only the projector\'s own controls; closed, the page has them again',
      reached.length >= 8 && reached.every((x) => x === 'projector') && focusable === 'projector', `${reached.filter((x) => x === 'projector').length} of the projector${reached.some((x) => x !== 'projector') ? `; also ${reached.filter((x) => x !== 'projector').join(', ')}` : ''}; afterwards ${focusable}`);
    await js(`localStorage.removeItem('stage'); localStorage.removeItem('theme')`);

    // ---------- caption windows across a reload of the main window, and closing them ----------
    const displays = [newWindow(1000, 600), newWindow(1000, 600)];
    for (const d of displays) await d.loadURL(`http://127.0.0.1:${server.port}/?display`);
    await win.loadURL(`http://127.0.0.1:${server.port}/`); // the old page says goodbye; the new one asks who is listening
    await waitFor((x) => x.status === 'ready', 10000);
    const fed = await until(async () => (await captionHint(displays[0])) === 'Microphone is off' && (await captionHint(displays[1])) === 'Microphone is off', 5000);
    const afterReload = await Promise.all(displays.map(captionHint));
    await click('toggle');
    const listening = await until(async () => (await captionHint(displays[0])) === 'Listening…', 5000);
    t.check('UI-PROJ-05', 'caption windows open while the main window is reloaded are fed again by the new page', fed && listening,
      `after the reload: ${JSON.stringify(afterReload)}; after Start: ${JSON.stringify(await captionHint(displays[0]))}`);
    await closeWindow(displays[0]);
    await js(tapCaptions);
    await until(async () => (await js('window.__captions')) > 0, 5000); // live text and speech changes go on meanwhile
    await sleep(1000);
    const stillFed = await js('window.__captions');
    await closeWindow(displays[1]);
    await sleep(300);
    await js('window.__captions = 0');
    await sleep(2500);
    const afterAll = await js('window.__captions');
    await click('toggle');
    t.check('UI-PROJ-06', 'closing one caption window keeps the other fed; once both are closed the page stops sending captions', stillFed > 0 && afterAll === 0,
      `${stillFed} caption updates with one window left, then ${afterAll} in 2.5 s of recording with none`);

    // ---------- settings drawer ----------
    await click('openSettings');
    await sleep(300);
    await js(`(() => { const i = document.getElementById('tune-silenceMs'); i.value = 1500; i.dispatchEvent(new Event('change')); })()`);
    await sleep(400);
    const changed = await js(`({ value: document.getElementById('tune-silenceMs').value, marked: document.getElementById('tune-silenceMs').closest('.setting').classList.contains('changed'), meters: document.querySelectorAll('#settingsLevels .level').length })`);
    await shot('settings');
    await click('tuningReset');
    await sleep(400);
    const reset = await js(`({ value: document.getElementById('tune-silenceMs').value, marked: document.getElementById('tune-silenceMs').closest('.setting').classList.contains('changed') })`);
    t.check('UI-SET-01', 'a slider change is applied and marked; Reset restores it; a meter per mic in Settings',
      changed.value === '1500' && changed.marked && reset.value === '700' && !reset.marked && changed.meters === 2, JSON.stringify({ changed, reset }));
    await click('settingsClose');

    // ---------- mics coming and going ----------
    s = await open();
    await pick(1, 'mic-b');
    await unplug('mic-b');
    await sleep(300);
    s = await state();
    t.check('UI-DEV-01', 'a chosen mic that is off shows "(not connected)"', s.fields[1].text === 'AirPods (not connected)', s.fields[1].text);
    await click('toggle');
    s = await waitFor((x) => x.recording);
    t.check('UI-DEV-02', 'Start works with Mic 2 off: Mic 2 "not connected" plus a warning',
      s.recording && s.levels[1].state === 'not connected' && s.error.includes('Mic 2 (AirPods) is not connected'), s.error);
    await plug('mic-b');
    s = await waitFor((x) => x.levels[1].state !== 'not connected' && !x.error);
    t.check('UI-DEV-03', 'switching it on: it joins the recording and the warning goes', s.levels[1].state !== 'not connected' && !s.error);
    s = await waitFor((x) => finals(x).some((l) => l.mic === '2'), 20000);
    t.check('UI-DEV-04', 'the late mic is transcribed under Mic 2', finals(s).some((l) => l.mic === '2'));
    await unplug('mic-b');
    s = await waitFor((x) => x.levels[1].state === 'not connected');
    t.check('UI-DEV-05', 'unplugged while recording: "not connected", a warning, Mic 1 keeps recording', s.recording && s.levels[1].state === 'not connected' && s.error.includes('not connected'));
    await shot('mic-disconnected');
    await click('toggle');
    await plug('mic-b');

    s = await open();
    await pick(0, 'mic-c');
    await unplug('mic-c');
    await click('toggle');
    s = await waitFor((x) => x.error);
    t.check('UI-DEV-06', 'the only mic missing: a clear message and no recording', !s.recording && s.error.includes('not connected'), s.error);
    await plug('mic-c');

    s = await open();
    await pick(0, 'mic-a');
    await pick(1, 'mic-b');
    await click('toggle');
    await waitFor((x) => x.recording);
    await sleep(1500);
    await pick(1, 'mic-c');
    await sleep(1200);
    s = await state();
    t.check('UI-DEV-07', 'changing Mic 2 while recording keeps recording', s.recording && !s.error && s.levels.length === 2);
    // Auto gain turns every mic up and down by itself; with several, the server tells the speakers apart by their levels.
    const gains = () => js(`window.__mics.map((m) => m.id + ' ' + m.autoGainControl)`) as Promise<string[]>;
    const withTwo = await gains();
    await pick(1, 'none');
    await sleep(1200);
    s = await state();
    const withOne = (await gains()).slice(withTwo.length);
    t.check('UI-DEV-14', 'two mics are recorded without the browser\'s auto gain, one alone with it, also when the second comes or goes while recording',
      withTwo.length >= 4 && withTwo.every((m) => m.endsWith(' false')) && withOne.join() === 'mic-a true', `two mics: ${withTwo.join(', ')}; then one: ${withOne.join(', ')}`);
    t.check('UI-DEV-08', 'Mic 2 set to None while recording: one unlabeled meter, new lines unlabeled', s.recording && s.levels.length === 1 && !s.levels[0].who);
    await click('toggle');

    s = await open();
    await js(`window.__fake.rates['mic-b'] = 8000`);
    await pick(1, 'mic-b');
    await click('toggle');
    s = await waitFor((x) => x.error);
    t.check('UI-DEV-09', 'a mic recording at 8 kHz gets a "less accurate" warning', s.error.includes('8 kHz'), s.error);
    await click('toggle');

    // A second Bluetooth headset on a Mac: open, but macOS sends only digital silence from its mic.
    s = await open();
    await js(`(() => { window.__fake.devices.find((d) => d.deviceId === 'mic-a').label = 'Jabra Evolve 65 TE (Bluetooth)'; window.__fake.silent = ['mic-b']; navigator.mediaDevices.dispatchEvent(new Event('devicechange')); })()`);
    await sleep(300);
    await pick(0, 'mic-a');
    await pick(1, 'mic-b');
    await click('toggle');
    s = await waitFor((x) => x.error.includes('sends no sound'), 12000);
    t.check('UI-DEV-12', 'a mic that sends only digital silence: "no sound", a warning naming it, the one-Bluetooth-mic hint, Mic 1 keeps recording',
      s.recording && s.levels[1].state === 'no sound' && s.levels[0].state !== 'no sound' && s.error.includes('Mic 2 (AirPods) sends no sound') && s.error.includes('one Bluetooth headset'), s.error);
    await js(`window.__fake.silent = []`);
    await unplug('mic-b');
    await waitFor((x) => x.levels[1].state === 'not connected');
    await plug('mic-b');
    s = await waitFor((x) => x.levels[1].state !== 'not connected' && x.levels[1].state !== 'no sound' && !x.error, 8000);
    t.check('UI-DEV-13', 'the same mic back with sound: the warning goes', s.levels[1].state !== 'no sound' && !s.error, s.error);
    await click('toggle');

    // ---------- remembered choices ----------
    s = await open();
    await pick(0, 'mic-a');
    await pick(1, 'mic-b');
    await win.loadURL(`http://127.0.0.1:${server.port}/`);
    s = await waitFor((x) => x.fields[1]?.value === 'mic-b', 5000);
    t.check('UI-DEV-10', 'mic choices are remembered after a reload', s.fields[0].value === 'mic-a' && s.fields[1].value === 'mic-b');
    await js(`(() => { const d = window.__fake.devices.find((x) => x.deviceId === 'mic-b'); d.deviceId = 'mic-b2'; window.__fake.present = window.__fake.present.map((x) => (x === 'mic-b' ? 'mic-b2' : x)); window.__fake.persist(); })()`);
    await win.loadURL(`http://127.0.0.1:${server.port}/`);
    s = await waitFor((x) => x.fields[1]?.value === 'mic-b2', 5000);
    t.check('UI-DEV-11', 'a re-paired mic (new id, same name) is found again', s.fields[1].value === 'mic-b2' && s.fields[1].text === 'AirPods');
    await js('sessionStorage.clear()');

    // ---------- speaker in the room ----------
    // Each (re)open of the speaker starts the fake mics' clips again (A 6.8 s, B 8.7 s), so levels are read soon after.
    const speakerState = () => js(`(() => {
      const s = document.getElementById('speaker');
      return { value: s.value, text: s.selectedOptions[0]?.text, options: [...s.options].map((o) => o.value), volumeShown: !document.getElementById('speakerVolumeField').hidden,
        volume: document.getElementById('speakerVolume').value, sink: window.__sink && window.__sink.ctx.state !== 'closed' ? window.__sink.id : null,
        mics: window.__mics.filter((m) => m.autoGainControl === false).map((m) => m.id) };
    })()`);
    const pickSpeaker = (value) => js(`(() => { const s = document.getElementById('speaker'); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change')); })()`);
    const setVolume = (value) => js(`(() => { const v = document.getElementById('speakerVolume'); v.value = ${value}; v.dispatchEvent(new Event('input')); v.dispatchEvent(new Event('change')); })()`);
    const loudest = async (ms = 2500) => { // dBFS; -Infinity when nothing plays on the picked output
      let max = -Infinity;
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        max = Math.max(max, (await js('window.__speakerLevel()')) ?? -Infinity);
        await sleep(50);
      }
      return max;
    };
    s = await open();
    let sp = await speakerState();
    t.check('UI-SPK-01', 'Speaker menu: None, System default and each output; it starts at None, without a volume slider, playing nothing',
      sp.value === 'none' && sp.options.join() === 'none,,out-laptop,out-bt' && !sp.volumeShown && !sp.sink, sp.options.join(' '));
    await pickSpeaker('out-bt');
    let level = await loudest();
    sp = await speakerState();
    s = await state();
    t.check('UI-SPK-02', 'choosing a speaker plays the mic on it at once, before Start, asking for no auto gain; the volume slider appears',
      sp.sink === 'out-bt' && level > -50 && !s.recording && sp.volumeShown && sp.mics.join() === 'mic-a', `${level.toFixed(1)} dBFS on ${sp.sink}; speaker mics ${sp.mics.join(' ')}`);
    s = await waitFor((x) => x.levels[0]?.width > 0, 3000);
    t.check('UI-SPK-10', 'the meter moves while only the speaker plays, for a sound check before Start', !s.recording && s.levels[0].width > 0, `${s.levels[0].width.toFixed(0)}%`);
    await shot('speaker');
    await pick(1, 'mic-b');
    await sleep(800);
    sp = await speakerState();
    t.check('UI-SPK-03', 'choosing Mic 2 adds it to the speaker', sp.sink === 'out-bt' && sp.mics.slice(-2).join() === 'mic-a,mic-b', sp.mics.join(' '));
    await click('toggle');
    await waitFor((x) => x.recording);
    await sleep(1000);
    const during = await speakerState();
    await click('toggle');
    await sleep(800);
    level = await loudest();
    sp = await speakerState();
    t.check('UI-SPK-04', 'Start and Stop leave the speaker playing', during.sink === 'out-bt' && sp.sink === 'out-bt' && level > -50, `${level.toFixed(1)} dBFS after Stop`);
    await pickSpeaker('out-laptop');
    await sleep(500);
    const loud = await loudest(1000);
    await setVolume(0);
    await sleep(300);
    const quiet = await loudest(1000);
    sp = await speakerState();
    t.check('UI-SPK-05', 'another output takes over the sound; volume 0 silences it', sp.sink === 'out-laptop' && loud > -50 && quiet < -90, `${loud.toFixed(1)} → ${quiet.toFixed(1)} dBFS`);
    await setVolume(40);
    await win.loadURL(`http://127.0.0.1:${server.port}/`);
    await waitFor((x) => x.status === 'ready', 5000);
    sp = await speakerState();
    t.check('UI-SPK-06', 'after a reload the speaker is back at None and the volume is remembered', sp.value === 'none' && !sp.sink && sp.volume === '40', JSON.stringify({ value: sp.value, volume: sp.volume }));
    await pickSpeaker('out-bt');
    await sleep(500);
    await unplug('out-bt');
    s = await waitFor((x) => x.error.includes('Party Speaker'), 3000);
    await sleep(200);
    sp = await speakerState();
    t.check('UI-SPK-07', 'the speaker switched off: it stops playing (no fallback to the laptop), shows "(not connected)" and a warning',
      !sp.sink && sp.text === 'Party Speaker (not connected)' && s.error.includes('The speaker (Party Speaker) is not connected'), `${sp.text}; ${s.error}`);
    await shot('speaker-disconnected');
    await js(`window.__fake.devices.find((d) => d.deviceId === 'out-bt').deviceId = 'out-bt2'`); // re-paired: a new id
    await plug('out-bt2');
    s = await waitFor((x) => !x.error, 3000);
    level = await loudest();
    sp = await speakerState();
    t.check('UI-SPK-08', 'the speaker back, even under a new id: it plays again and the warning goes', sp.sink === 'out-bt2' && sp.value === 'out-bt2' && level > -50 && !s.error,
      `${level.toFixed(1)} dBFS on ${sp.sink}; ${s.error}`);
    s = await state();
    const moving = s.levels.map((l) => l.width);
    await pickSpeaker('none');
    await sleep(300);
    sp = await speakerState();
    s = await state();
    t.check('UI-SPK-09', 'None stops the speaker, hides the volume and sets the meters back to zero',
      !sp.sink && !sp.volumeShown && sp.value === 'none' && moving.some((w) => w > 0) && s.levels.every((l) => l.width === 0), `meters ${moving.map((w) => w.toFixed(0)).join('/')} → ${s.levels.map((l) => l.width).join('/')} %`);

    // ---------- mute ----------
    // The audio the page sends, measured: each chunk's loudest sample per mic, so a muted mic must give exact zeros
    // (a meter reads 0 % in every pause too). Installed once per page load.
    const tapSent = () => js(`(() => {
      window.__sent = [];
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (data instanceof ArrayBuffer) {
          const samples = new Float32Array(data, 4);
          const length = samples.length / new Uint32Array(data, 0, 1)[0];
          const peaks = [];
          for (let i = 0; i < samples.length; i++) peaks[Math.floor(i / length)] = Math.max(peaks[Math.floor(i / length)] ?? 0, Math.abs(samples[i]));
          window.__sent.push({ at: performance.now(), peaks });
        }
        return send.call(this, data);
      };
    })()`);
    const sentBetween = (from, to = 1e12) => js(`window.__sent.filter((c) => c.at >= ${from} && c.at < ${to}).map((c) => c.peaks)`);
    const peak = (sent, mic) => Math.max(0, ...sent.map((p) => p[mic]));
    const muteMic = (mic) => js(`(() => { document.querySelectorAll('#levels .level')[${mic}].querySelector('.mute').click(); return performance.now(); })()`);
    s = await open();
    await pick(1, 'mic-b');
    await tapSent();
    await muteMic(1);
    s = await state();
    const inSettings = await js(`[...document.querySelectorAll('#settingsLevels .level')].map((l) => l.querySelector('.mute').textContent + '/' + l.querySelector('.speaking').textContent)`);
    t.check('UI-MUTE-01', 'a Mute button on each mic\'s meter; Mute on Mic 2 before Start: "muted" and "Unmute", in Settings too',
      s.levels.map((l) => l.mute).join() === 'Mute,Unmute' && s.levels[1].state === 'muted' && inSettings.join() === 'Mute/listening,Unmute/muted',
      `${s.levels.map((l) => `${l.who} ${l.mute}/${l.state}`).join(', ')}; Settings ${inSettings.join(', ')}`);
    await click('toggle');
    let started = await js('performance.now()');
    s = await waitFor((x) => finals(x).some((l) => l.mic === '1') && !x.lines.some((l) => l.partial), 20000);
    let sent = await sentBetween(started);
    await shot('mic-muted');
    t.check('UI-MUTE-02', 'Mic 2 muted from Start: it sends exact zeros, Mic 1 is transcribed, nothing under Mic 2, no "no sound" warning after 5 s',
      sent.length > 50 && peak(sent, 1) === 0 && peak(sent, 0) > 0.01 && finals(s).length >= 1 && s.lines.every((l) => l.mic === '1') && s.levels[1].state === 'muted' && !s.error,
      `${sent.length} chunks, peak Mic 1 ${peak(sent, 0).toFixed(3)}, Mic 2 ${peak(sent, 1)}; lines ${s.lines.map((l) => l.who).join(' ')}; error "${s.error}"`);
    await click('toggle');
    await sleep(800);
    await click('toggle'); // the fake mics' clips start again: B talks for 8.7 s
    await waitFor((x) => x.recording);
    await sleep(1500);
    const stillMuted = (await state()).levels[1].state === 'muted';
    const opens = await js('window.__mics.length');
    const unmutedAt = await muteMic(1);
    await sleep(2500);
    const mutedAt = await muteMic(1);
    const reopened = (await js('window.__mics.length')) !== opens;
    await sleep(1500);
    const unmuted = await sentBetween(unmutedAt + 300, mutedAt);
    const remuted = await sentBetween(mutedAt + 300);
    s = await waitFor((x) => finals(x).some((l) => l.mic === '2') && !x.lines.some((l) => l.partial), 20000);
    t.check('UI-MUTE-03', 'Mute stays through Stop and Start; Unmute while recording: Mic 2\'s sound is back at once, without reopening the mic',
      stillMuted && !reopened && unmuted.length >= 15 && peak(unmuted, 1) > 0.01, `muted after Start: ${stillMuted}; reopened: ${reopened}; ${unmuted.length} chunks unmuted, peak Mic 2 ${peak(unmuted, 1).toFixed(3)}`);
    t.check('UI-MUTE-04', 'Mute while recording: exact zeros from Mic 2 from then on; what it heard before is still transcribed under Mic 2; Mic 1 records on',
      remuted.length >= 10 && peak(remuted, 1) === 0 && peak(remuted, 0) > 0.01 && s.levels[1].state === 'muted' && finals(s).some((l) => l.mic === '2') && s.recording,
      `${remuted.length} chunks, peak Mic 1 ${peak(remuted, 0).toFixed(3)}, Mic 2 ${peak(remuted, 1)}; Mic 2 lines: ${finals(s).filter((l) => l.mic === '2').map((l) => l.text.slice(0, 30)).join(' | ')}`);
    // Unplugged and back, still recording: its clip starts again as it opens, so B talks at once.
    const openings = await js('window.__mics.length');
    await unplug('mic-b');
    await waitFor((x) => x.error.includes('not connected'), 5000);
    await plug('mic-b');
    const isBack = await until(async () => (await js('window.__mics.length')) > openings, 5000);
    const backAt = await js('performance.now()');
    await sleep(2000);
    const asMuted = await sentBetween(backAt);
    const backState = (await state()).levels[1].state;
    const heardAt = await muteMic(1);
    await sleep(1500);
    const asUnmuted = await sentBetween(heardAt + 300);
    t.check('UI-MUTE-07', 'a muted mic unplugged while recording and plugged in again: it comes back muted, exact zeros while its person talks; Unmute brings its sound',
      isBack && asMuted.length >= 10 && peak(asMuted, 1) === 0 && backState === 'muted' && peak(asUnmuted, 1) > 0.01, `back: ${isBack}, ${backState}; ${asMuted.length} chunks, peak ${peak(asMuted, 1)}; unmuted ${peak(asUnmuted, 1).toFixed(3)}`);
    await click('toggle');
    // The speaker: a muted mic is not played. Mic 1 alone; its clip (6.8 s) starts when the speaker opens.
    s = await open();
    await muteMic(0);
    await pickSpeaker('out-bt');
    await sleep(500);
    const whileMuted = await loudest(1000);
    await muteMic(0);
    const afterUnmute = await loudest(1000);
    await muteMic(0);
    await sleep(300);
    const mutedAgain = await loudest(1000);
    t.check('UI-MUTE-05', 'a muted mic is not played on the speaker, opened muted or muted while playing; unmuted, it plays',
      whileMuted < -90 && afterUnmute > -50 && mutedAgain < -90, `${whileMuted.toFixed(1)} → ${afterUnmute.toFixed(1)} → ${mutedAgain.toFixed(1)} dBFS`);
    await pickSpeaker('none');
    // Not remembered: a mic picked in its menu starts unmuted, and after a reload every mic is on.
    await pick(1, 'mic-b');
    await muteMic(1);
    await pick(1, 'mic-c');
    const newMic = (await state()).levels[1].mute;
    await muteMic(1);
    await win.loadURL(`http://127.0.0.1:${server.port}/`);
    s = await waitFor((x) => x.fields[1]?.value === 'mic-c', 5000);
    t.check('UI-MUTE-06', 'a mic picked in its menu starts unmuted; after a reload the mics are remembered and none is muted',
      newMic === 'Mute' && s.fields[1].value === 'mic-c' && s.levels.length === 2 && s.levels.every((l) => l.mute === 'Mute' && l.state !== 'muted'),
      `new Mic 2: ${newMic}; after reload ${s.levels.map((l) => `${l.who} ${l.mute}/${l.state}`).join(', ')}`);

    // ---------- server restart mid-recording ----------
    s = await open();
    await pick(1, 'mic-b');
    await click('toggle');
    await sleep(4000);
    const port = server.port;
    await server.stop();
    await sleep(2500);
    server = await serve({ env: { PORT: String(port) } });
    const bothHeard = (x) => ['1', '2'].every((mic) => finals(x).some((l) => l.mic === mic));
    s = await waitFor((x) => x.status === 'ready' && bothHeard(x), 30000);
    t.check('UI-NET-01', 'server restarted mid-recording, while two people talk: the page reconnects and transcribes what it recorded meanwhile, with a line on each person’s mic',
      s.recording && bothHeard(s) && finals(s).every((l) => l.mic), finals(s).map((l) => `${l.who}: ${l.text.slice(0, 20)}`).join(' | '));
    await click('toggle');

    // ---------- look: light mode, phone width ----------
    nativeTheme.themeSource = 'light'; // nothing chosen on this server's page: it follows the system, to Simple light
    await until(() => js(`document.documentElement.dataset.theme === 'simple-light'`), 3000);
    await settled(win);
    await shot('light');
    nativeTheme.themeSource = 'system';
    const phone = newWindow(390, 844);
    await open(server, phone);
    await js(`(() => { const s = document.querySelectorAll('#mics select')[1]; s.value = 'mic-b'; s.dispatchEvent(new Event('change')); })()`, phone);
    const width = await js('[document.documentElement.scrollWidth, window.innerWidth]', phone);
    t.check('UI-LOOK-01', 'phone width: nothing scrolls sideways', width[0] <= width[1], `${width[0]} px page in ${width[1]} px`);
    await shot('phone', phone);
    phone.destroy();

    // ---------- other server setups ----------
    const deep = path.join(scratch('deep'), ...Array(6).fill('a-folder-with-a-long-name'), 'transcripts'); // macOS's own temporary folder is as deep
    const one = await serve({ env: { MAX_MICS: '1', TRANSCRIPTS_DIR: deep } });
    s = await open(one);
    t.check('UI-CFG-01', 'MAX_MICS=1: a single "Microphone" menu, as before two mics existed', s.fields.length === 1 && s.fields[0].name === 'Microphone');
    await click('toggle');
    await until(async () => (await js("document.getElementById('file').textContent")).includes('a-folder-with-a-long-name'), 10000);
    const sizes: number[][] = [];
    for (const [width, height] of [[1100, 900], [860, 620], [390, 844]] as const) {
      win.setContentSize(width, height);
      await until(async () => (await js('innerWidth')) === width, 3000);
      sizes.push(await js("[document.documentElement.scrollWidth, innerWidth, document.getElementById('file').textContent.length]"));
    }
    await shot('long-path');
    win.setContentSize(1100, 900);
    await click('toggle');
    t.check('UI-LOOK-11', 'a transcripts folder with a long path: its line in the foot wraps, and nothing scrolls sideways at 1100, 860 and 390 px',
      sizes.every(([page, window, text]) => page <= window && text > 150), sizes.map(([page, window, text]) => `${page} px page in ${window} px, ${text} characters`).join(' | '));
    const three = await serve({ env: { MAX_MICS: '3' } });
    s = await open(three);
    await pick(1, 'mic-b');
    await pick(2, 'mic-c');
    await click('toggle');
    s = await waitFor((x) => finals(x).some((l) => l.mic === '3'), 20000);
    t.check('UI-CFG-02', 'MAX_MICS=3: a third menu, three mics record, Mic 3 has its own lines', s.levels.length === 3 && finals(s).some((l) => l.mic === '3'));
    await click('toggle');
    const energy = await serve({ env: { VAD: 'energy' } });
    s = await open(energy);
    t.check('UI-CFG-03', 'with the loudness detector the Silero threshold slider is greyed out', await js(`document.getElementById('tune-vadThreshold').disabled`));
    // Save audio on a disk that fills up (#19): no file may grow past 20 blocks (20 KB on macOS, 10 KB on Linux), so the
    // WAV is full within a second of Start.
    if (process.platform === 'win32') t.skip('UI-DISK-01', 'Save audio on a disk that fills up: the box unticks', 'needs ulimit (macOS, Linux)');
    else {
      const small = await serve({ maxFileBlocks: 20 });
      s = await open(small);
      await click('saveAudio');
      const ticked = await js(`document.getElementById('saveAudio').checked`);
      await click('toggle');
      s = await waitFor((x) => x.error.startsWith('Could not save audio'), 15000);
      const box = await js(`({ checked: document.getElementById('saveAudio').checked, saved: localStorage.getItem('saveAudio') })`);
      await click('toggle');
      await win.loadURL(`http://127.0.0.1:${small.port}/`);
      await waitFor((x) => x.status === 'ready', 5000);
      const reloaded = await js(`document.getElementById('saveAudio').checked`);
      t.check('UI-DISK-01', 'Save audio on a disk that fills up: "Could not save audio" and the box unticks; the saved choice stays, so a reload ticks it again',
        ticked && s.error.startsWith('Could not save audio') && !box.checked && box.saved === 'true' && reloaded,
        `error "${s.error}"; the box ${box.checked ? 'still ticked' : 'unticked'}, saved choice ${box.saved}; after a reload ${reloaded ? 'ticked' : 'unticked'}`);
    }
    // A models folder with only Parakeet 110M: the other models show their download size and ask first.
    const few = scratch('few-models');
    scratchDirs.push(few);
    for (const f of ['silero_vad.onnx', 'Sped_ParakeetRomanian_110M_TDT-CTC-Q8_0.gguf']) fs.symlinkSync(path.join(ROOT, 'models', f), path.join(few, f));
    const fewServer = await serve({ env: { MODELS_DIR: few } });
    s = await open(fewServer);
    await js(`window.__confirmed = []; window.confirm = (q) => (window.__confirmed.push(q), false); true`);
    await js(`(() => { const m = document.getElementById('model'); m.value = 'orukeet'; m.dispatchEvent(new Event('change')); })()`);
    await sleep(500);
    const asked = await js('window.__confirmed');
    s = await state();
    t.check('UI-MODEL-01', 'a model not downloaded shows its size and asks before downloading; No changes nothing',
      s.models.some((m) => /\(download .+\)/.test(m)) && asked.length === 1 && /Download Orukeet/.test(asked[0]) && s.status === 'ready', asked[0]);
    // The menu's two groups (#28): Recommended first, with Canary, then Other models; every entry with its reason.
    const groups = await js(`[...document.querySelectorAll('#model optgroup')].map((g) => ({ label: g.label, options: [...g.querySelectorAll('option')].map((o) => o.text) }))`); // an <optgroup> has no .options
    t.check('UI-MODEL-03', 'the Model menu has a Recommended group first (Canary in it) and an Other models group, every entry with a one-line reason after a dash',
      groups.length === 2 && groups[0].label === 'Recommended' && groups[1].label === 'Other models' && groups[0].options.some((o) => /^NVIDIA Canary 1B v2 — /.test(o))
        && groups.every((g) => g.options.length > 0 && g.options.every((o) => / — .+/.test(o))),
      groups.map((g) => `${g.label}: ${g.options.length}`).join('; '));
    // The ElevenLabs cloud model, against the stand-in (never the real service): the page says the audio leaves.
    const fake = await fakeElevenLabs();
    fakes.push(fake);
    const cloudServer = await serve({ model: 'elevenlabs-scribe-v2', env: { ELEVENLABS_API_KEY: 'test-key', ELEVENLABS_BASE_URL: fake.url } });
    s = await open(cloudServer);
    const privacy = () => js(`(() => { const p = document.getElementById('privacy'); return { text: p.textContent, color: getComputedStyle(p).color, cloud: p.classList.contains('cloud') }; })()`);
    const onCloud = await privacy();
    await click('toggle');
    s = await waitFor((x) => x.lines.some((l) => l.partial && /^ascult \d+$/.test(l.text)), 15000);
    const live = s.lines.filter((l) => l.partial).map((l) => l.text);
    s = await waitFor((x) => finals(x).length >= 1, 20000);
    await shot('cloud');
    await click('toggle');
    const cloudFinals = finals(s).map((l) => l.text);
    await js(`(() => { const m = document.getElementById('model'); m.value = 'parakeet-ro-110m'; m.dispatchEvent(new Event('change')); })()`);
    for (let n = 0; n < 75 && (await privacy()).cloud; n++) await sleep(200); // the server confirms the switch
    s = await waitFor((x) => x.status === 'ready', 15000);
    const onLocal = await privacy();
    t.check('UI-MODEL-02', 'the ElevenLabs model (with a key): in the menu; the footer says the speech goes to the internet, in the warning colour; live and final lines are its texts; a local model brings the local note back',
      s.models.some((m) => /ElevenLabs/.test(m)) && onCloud.cloud && /internet/.test(onCloud.text) && onCloud.color !== onLocal.color
        && live.length > 0 && cloudFinals.length > 0 && cloudFinals.every((x) => /^propoziția \d+$/.test(x)) && !onLocal.cloud && /No audio leaves/.test(onLocal.text),
      `footer: "${onCloud.text}"; live ${live.join(' | ')}; finals ${cloudFinals.join(' | ')}; after switching: "${onLocal.text}"`);

    // ---------- speaking order, from a stand-in server (#50) ----------
    // The rest of a sentence cut for being too long (#7) starts before the sentence the other mic started meanwhile,
    // but gets its id after it, and its live line comes later. The page, Copy and Download put it first, as the .txt
    // does (the same rule, web/order.ts). Before the fix they went by id: Mic 2's line came first.
    const stand = await fakeServer();
    fakes.push(stand);
    await win.loadURL(stand.url);
    await js('localStorage.clear(); sessionStorage.clear()');
    await win.loadURL(stand.url);
    await waitFor((x) => x.status === 'ready' && x.maxMics >= 2, 10000);
    await pick(1, 'mic-b'); // two mics: lines say which mic heard them
    const said = [
      { id: 5, mic: 0, start: 1805.216, end: 1810.624, text: 'Am terminat capitolul doi.' },
      { id: 6, mic: 1, start: 1813.024, end: 1814.112, text: 'Cifrele bine.' },
      { id: 7, mic: 0, start: 1811.008, end: 1816.384, text: 'Vreau să subliniez că toate merg.' },
    ];
    for (const l of said) {
      stand.send({ type: 'vad', mic: l.mic, speaking: true, id: l.id });
      stand.send({ type: 'partial', mic: l.mic, id: l.id, start: l.start, text: l.text.split(' ')[0] });
    }
    for (const l of said) stand.send({ type: 'final', ...l, model: 'fake', ms: 30 });
    s = await waitFor((x) => finals(x).length === 3, 5000);
    await click('copy');
    await click('download');
    await sleep(300);
    const spoken = ['[30:05] Mic 1: Am terminat capitolul doi.', '[30:11] Mic 1: Vreau să subliniez că toate merg.', '[30:13] Mic 2: Cifrele bine.'];
    const onPage = finals(s).map((l) => `${l.who}: ${l.text}`);
    const copied = (await js('window.__clipboard ?? ""')).split('\n');
    const downloaded = (await js('window.__download ?? ""')).trim().split('\n');
    t.check('UI-TX-06', 'the rest of a cut sentence, which started first but got its id and live line later: first on the page, in Copy and in Download (speaking order, as the .txt)',
      downloaded.join('\n') === spoken.join('\n') && copied.join('\n') === spoken.map((l) => l.slice(8)).join('\n') && onPage.join('\n') === copied.join('\n'),
      `Download ${JSON.stringify(downloaded)}; on the page ${onPage.map((l) => l.slice(0, 12)).join(' | ')}; Copy ${copied.map((l) => l.slice(0, 12)).join(' | ')}`);
    // Copy pressed twice within its 1.2 s of "Copied": it took "Copied" for its own label and kept it until the page was
    // loaded again. Found by the robot (test/ui/robot.ts) on its first day.
    await sleep(1300); // the Copy above
    await click('copy');
    await sleep(300);
    await click('copy');
    await sleep(100);
    const copyNow = await js(`document.getElementById('copy').textContent`);
    await sleep(1300);
    const copyThen = await js(`document.getElementById('copy').textContent`);
    t.check('UI-TX-07', 'Copy pressed twice quickly: "Copied" for a moment, then "Copy" again', copyNow === 'Copied' && copyThen === 'Copy', `"${copyNow}", then "${copyThen}"`);

    // What a model writes is text, whatever it looks like: a cloud model's words come from another computer.
    const looksLikeHtml = 'Scrieți <b data-heard>tare</b> &amp; <img src=x onerror="window.__ran = 1"> aici.';
    stand.send({ type: 'partial', mic: 0, id: 8, start: 1820, text: looksLikeHtml });
    await waitFor((x) => x.lines.some((l) => l.partial), 3000);
    const liveText = (await state()).lines.find((l) => l.partial)?.text;
    stand.send({ type: 'final', mic: 0, id: 8, start: 1820, end: 1823, text: looksLikeHtml, model: 'fake', ms: 30 });
    s = await waitFor((x) => finals(x).length === 4, 3000);
    await click('projector');
    await sleep(500);
    const became = await js(`({ made: document.querySelectorAll('[data-heard], img[src="x"]').length, ran: Boolean(window.__ran), projected: [...document.querySelectorAll('.stage-line')].some((l) => l.textContent.includes('<b data-heard>')) })`);
    await key('Escape');
    t.check('UI-TX-09', 'words that look like HTML stay words, live and final, on the page and in the projector: nothing of them becomes part of the page or runs',
      liveText === looksLikeHtml && finals(s).at(-1).text === looksLikeHtml && became.made === 0 && !became.ran && became.projected, `live "${liveText}"; final "${finals(s).at(-1).text}"; ${JSON.stringify(became)}`);

    // The Model menu rebuilt (a new list, a download's progress, a model switch): still only its two groups. Each
    // rebuild used to leave the old <optgroup>s behind, empty, as stacked "Recommended" / "Other models" headers.
    const standModel = (id, label, tier, installed) => ({ id, label, engine: 'fake', tier, reason: 'for the test', size: '1 MB', download: '1 MB', notes: 'Stand-in.', cloud: false, installed, progress: null });
    stand.send({ type: 'models', active: 'fake', models: [standModel('fake', 'Fake model', 'recommended', true), standModel('fake-2', 'Second fake', 'other', false)] });
    for (const progress of [0.1, 0.5]) stand.send({ type: 'progress', id: 'fake-2', progress });
    stand.send({ type: 'status', state: 'loading', message: 'Loading Second fake', model: 'fake-2' });
    // The switch is the last message, so once the status line shows it every rebuild has happened.
    for (let n = 0; n < 50 && (await js(`document.getElementById('statusText').textContent`)) !== 'Loading Second fake'; n++) await sleep(100);
    const rebuilt = await js(`[...document.querySelectorAll('#model optgroup')].map((g) => \`\${g.label} (\${g.children.length})\`)`);
    t.check('UI-MODEL-04', 'the Model menu rebuilt four times (new list, two download steps, a model switch): still one Recommended and one Other models group, none empty',
      rebuilt.join(', ') === 'Recommended (1), Other models (1)', rebuilt.join(', '));
  } catch (err: any) {
    t.check('UI-RUN', 'the UI run finished', false, err.stack);
  } finally {
    // Judged here, so also over a run that stopped early. The theme checks need no model and run on a computer that has
    // none; the rest stops there, and an error of the test's own preload went unseen until the full tier on main (§12,
    // 2026-12-17).
    t.check('UI-LOAD-02', 'no errors in the page console', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
    // Each step named, so a hang here (TESTING.md §12, twice in 2026-11) says where it is.
    console.log('[teardown] stopping the servers');
    for (const s of servers) await s.stop().catch(() => {});
    console.log('[teardown] closing the stand-ins');
    for (const fake of fakes) await fake.close();
    console.log('[teardown] removing the scratch folders');
    for (const dir of [SPEAKERS, ...scratchDirs]) fs.rmSync(dir, { recursive: true, force: true });
    console.log(`\nscreenshots: ${OUT}`);
    t.finish();
    app.exit((process.exitCode ?? 0) as number); // a number here, or unset
  }
});
