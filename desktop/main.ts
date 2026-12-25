// Desktop app (Electron): runs the transcription server in the background and shows its page in a window.
// Users install a .dmg / .exe and never see a terminal. From source: npm run app
import { app, BrowserWindow, Menu, dialog, screen, session, shell, systemPreferences, utilityProcess } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_PORT, appPort } from './port.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOST = '127.0.0.1';
const TEST = process.env.LT_TEST === '1'; // automated checks: no microphone prompt, window stays hidden

// The windows show pages of this computer only, so they need no proxy. Without this, Chromium on Windows asks the network
// for one at every start (http://wpad/, "Automatically detect settings"): SMOKE-04. The server's own downloads are Node's.
app.commandLine.appendSwitch('no-proxy-server');

// A second launch just focuses the first window. exit(), not quit(): before the app is ready quit() only asks, so the
// second one went on, started a server of its own and ended in an error box, "Live Transcriber stopped" (ROOM-18).
if (!app.requestSingleInstanceLock()) app.exit();

// Packaged: downloaded models, settings and API keys (.env.local) in the app's data folder, transcripts in Documents
// where people find them; the default model ships inside the app. From source: the repository's folders, shared with
// `npm start`.
const userData = app.getPath('userData');
const paths = app.isPackaged
  ? {
      models: path.join(userData, 'models'),
      settings: path.join(userData, 'settings.json'),
      profiles: path.join(userData, 'profiles.json'), // per-mic profiles, beside the settings
      env: path.join(userData, '.env.local'),
      transcripts: path.join(app.getPath('documents'), 'Live Transcriber'),
      // A speaker's calibration recordings (#83): private voice recordings, kept with the settings, not in Documents.
      calibration: path.join(userData, 'calibration'),
      logs: path.join(userData, 'logs'),
    }
  : {
      models: path.join(ROOT, 'models'),
      settings: path.join(ROOT, '.settings.json'),
      profiles: path.join(ROOT, 'profiles.json'),
      env: path.join(ROOT, '.env.local'),
      transcripts: path.join(ROOT, 'transcripts'),
      calibration: path.join(ROOT, 'calibration'),
      logs: path.join(userData, 'logs'),
    };

// The user manual (docs/manual/, built by npm run manual) in the system's language, shipped with the app.
const manualPath = () => path.join(ROOT, 'docs', 'manual', `Live-Transcriber-Manual-${app.getLocale().startsWith('ro') ? 'RO' : 'EN'}.pdf`);

let server: Electron.UtilityProcess | null = null;
let mainWindow: BrowserWindow | null = null;
let calibrationWindow: BrowserWindow | null = null;
let serverUrl: string | null = null; // once the server answers
let quitting = false;

/** Starts server.ts as a utility process and resolves with its URL once it answers. */
async function startServer(): Promise<string> {
  // The same port at every launch (desktop/port.ts), so the page finds the theme, mics and projector settings it kept.
  const { port, fixed } = await appPort(HOST, { test: TEST });
  fs.mkdirSync(paths.logs, { recursive: true });
  const log = fs.createWriteStream(path.join(paths.logs, 'server.log'), { flags: 'a' });
  log.write(`\n--- ${new Date().toISOString()} Live Transcriber ${app.getVersion()} ---\n`);
  if (!fixed && !TEST) log.write(`Port ${APP_PORT} is taken (another program, or another copy of the app): using ${port}. The page starts without its theme, mics and projector settings this time.\n`);

  server = utilityProcess.fork(path.join(ROOT, 'server.ts'), [], {
    stdio: 'pipe',
    serviceName: 'Live Transcriber server',
    env: {
      ...process.env,
      HOST,
      PORT: String(port),
      MODELS_DIR: process.env.MODELS_DIR ?? paths.models,
      // The default model and the voice detector inside the installed app (scripts/bundle.ts): no download at first.
      BUNDLED_MODELS_DIR: app.isPackaged ? path.join(process.resourcesPath, 'models') : '',
      SETTINGS_FILE: process.env.SETTINGS_FILE ?? paths.settings,
      PROFILES_FILE: process.env.PROFILES_FILE ?? paths.profiles,
      ENV_FILE: process.env.ENV_FILE ?? paths.env,
      TRANSCRIPTS_DIR: process.env.TRANSCRIPTS_DIR ?? paths.transcripts,
      CALIBRATION_DIR: process.env.CALIBRATION_DIR ?? paths.calibration,
      AUTO_INSTALL: '1', // a default model that is missing all the same is downloaded, with a progress bar in the page
    } as Record<string, string>,
  });
  (server.stdout as NodeJS.ReadableStream).pipe(log); // stdio: 'pipe' gives both
  (server.stderr as NodeJS.ReadableStream).pipe(log);
  server.on('exit', (code) => {
    server = null;
    if (!quitting) {
      dialog.showErrorBox('Live Transcriber stopped', `The transcription engine stopped unexpectedly (code ${code}).\nDetails: ${path.join(paths.logs, 'server.log')}`);
      app.quit();
    }
  });

  const url = `http://${HOST}:${port}`;
  for (let i = 0; i < 200; i++) {
    try {
      if ((await fetch(url)).ok) return url;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('The transcription engine did not start. See the log in ' + paths.logs);
}

/**
 * The window takes the page's theme (#77): it stays hidden until the page has painted itself (ready-to-show), so a light
 * theme never flashes dark at launch, and then keeps the colour the page names (<meta name="theme-color">: the page's
 * ground, or the projector's in the caption window), so a resize shows no stripe of another colour. The theme is stored
 * in the page alone; the fixed port (desktop/port.ts) keeps the page's storage from one launch to the next.
 */
function followTheme(win: BrowserWindow) {
  win.webContents.on('did-change-theme-color', (_event, color) => color && win.setBackgroundColor(color));
}

/** The caption-only window goes to the projector (any display other than the main window's), full screen. */
function openCaptionWindow(url: string) {
  const here = screen.getDisplayMatching((mainWindow as BrowserWindow).getBounds()); // opened from the main window
  const target = screen.getAllDisplays().find((d) => d.id !== here.id);
  const area = (target ?? here).workArea;
  const win = new BrowserWindow({
    x: area.x + 40,
    y: area.y + 40,
    width: Math.min(1280, area.width - 80),
    height: Math.min(720, area.height - 80),
    title: 'Captions',
    backgroundColor: '#000000',
    show: false,
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false },
  });
  followTheme(win);
  win.once('ready-to-show', () => {
    win.show();
    if (target) win.setFullScreen(true);
  });
  win.loadURL(url);
}

/**
 * A speaker's calibration (#83): Help › Calibrate a speaker…, or the page's Calibrate Mic 2… and Calibrate a person…
 * (`search` then names the mic: ?calibrate&mic=2). The calibration's screens (/?calibrate) in a window of their own, so
 * a meeting in the main window goes on. Their Cancel, Discard and Back to the app close it instead of opening a second
 * main page.
 */
function openCalibrationWindow(search = '?calibrate') {
  if (!serverUrl) return;
  if (calibrationWindow) {
    // Open already: it keeps a calibration under way, and is brought to the front, told which mic was asked for (it
    // offers to switch while nothing is recorded: web/calibrate.ts).
    const mic = Number(new URLSearchParams(search).get('mic'));
    if (Number.isInteger(mic) && mic >= 1) {
      calibrationWindow.webContents.executeJavaScript(`window.postMessage(${JSON.stringify({ type: 'calibrate', mic: mic - 1 })}, location.origin)`).catch(() => {});
    }
    return calibrationWindow.focus();
  }
  const win = new BrowserWindow({
    width: 1100,
    height: 820,
    minWidth: 720,
    minHeight: 560,
    title: 'Calibration',
    backgroundColor: '#141412',
    show: false,
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false },
  });
  calibrationWindow = win;
  followTheme(win);
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => (calibrationWindow = null));
  win.webContents.on('will-navigate', (details) => {
    if (new URL(details.url).searchParams.has('calibrate')) return;
    details.preventDefault();
    win.close();
  });
  win.loadURL(`${serverUrl}/${search}`);
}

function createWindow(url: string) {
  serverUrl = url;
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 840,
    minWidth: 720,
    minHeight: 560,
    title: 'Live Transcriber',
    backgroundColor: '#141412',
    show: false, // until the page has painted: see followTheme()
    // Keep capturing at full speed when the window is minimised or behind the caption window.
    webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false },
  });
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    const asked = target.startsWith(url) ? new URL(target) : null;
    // The page's Calibrate Mic 2… and Calibrate a person… (/?calibrate&mic=2): the calibration window, with that mic.
    if (asked?.searchParams.has('calibrate')) openCalibrationWindow(asked.search);
    else if (target.startsWith(url) && target.includes('display')) openCaptionWindow(target);
    else if (/^https?:/.test(target)) shell.openExternal(target);
    return { action: 'deny' };
  });
  followTheme(mainWindow);
  mainWindow.once('ready-to-show', () => !TEST && (mainWindow as BrowserWindow).show());
  mainWindow.on('closed', () => (mainWindow = null));
  mainWindow.loadURL(url);
}

function buildMenu() {
  const openFolder = (dir: string) => {
    fs.mkdirSync(dir, { recursive: true });
    shell.openPath(dir);
  };
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' } as Electron.MenuItemConstructorOptions] : []),
    {
      label: 'File',
      submenu: [
        { label: 'Open transcripts folder', click: () => openFolder(process.env.TRANSCRIPTS_DIR ?? paths.transcripts) },
        { type: 'separator' },
        process.platform === 'darwin' ? { role: 'close' } : { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [{ role: 'reload' }, { role: 'togglefullscreen' }, { type: 'separator' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'resetZoom' }],
    },
    { role: 'windowMenu' },
    {
      label: 'Help',
      submenu: [
        { label: 'User manual', click: () => shell.openPath(manualPath()) },
        { type: 'separator' },
        { label: 'Open logs folder', click: () => openFolder(paths.logs) },
        { label: 'Open models folder', click: () => openFolder(process.env.MODELS_DIR ?? paths.models) },
        { type: 'separator' },
        // Gate G0 of #78: a person reads the calibration script in the app; npm run calibrate analyses what it saves.
        { label: 'Calibrate a speaker…', click: () => openCalibrationWindow() },
        { label: 'Open calibration folder', click: () => openFolder(process.env.CALIBRATION_DIR ?? paths.calibration) },
        { type: 'separator' },
        { label: 'Developer tools', role: 'toggleDevTools' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(async () => {
  // Only our own local page may use the microphone; macOS asks the user once.
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback) =>
    callback(['media', 'fullscreen', 'clipboard-sanitized-write'].includes(permission)));
  session.defaultSession.setPermissionCheckHandler((wc, permission) => ['media', 'fullscreen'].includes(permission));
  // No spelling dictionary: Chromium would download one from Google at the first start (Linux and Windows; the Mac has
  // its own), and this app contacts nobody by itself (SMOKE-04). setSpellCheckerEnabled(false) does not stop it.
  session.defaultSession.setSpellCheckerLanguages([]);
  if (process.platform === 'darwin' && !TEST) await systemPreferences.askForMediaAccess('microphone').catch(() => false);

  buildMenu();
  try {
    createWindow(await startServer());
  } catch (err: any) {
    dialog.showErrorBox('Live Transcriber could not start', err.message);
    app.quit();
  }
});

app.on('window-all-closed', () => app.quit());

// Ask the server to finish the sentence being spoken and stop its model, then quit.
app.on('before-quit', (event) => {
  if (!server || quitting) return;
  quitting = true;
  event.preventDefault();
  const done = () => app.exit(0);
  server.once('exit', done);
  server.postMessage('shutdown');
  setTimeout(() => {
    server?.kill();
    done();
  }, 35000); // it writes the last sentence for up to 30 s (LAST_WORDS_MS in server.ts)
});
