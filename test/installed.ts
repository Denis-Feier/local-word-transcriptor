// The installed app, from its installer to its removal, as somebody who downloads it has it (TESTING.md §9, DESK-03,
// DESK-06, DESK-08): the version people have now is installed and used, the new one goes over it, and then the new one
// starts on a computer without internet that never had it. Its window is pressed over Chromium's debugging port, people
// talk into a virtual microphone (room/cables.ts), and the systems' own installers, permissions and firewalls are used.
//
//   node test/installed.ts --before <the last release's .dmg/.exe, or its .app> --now <the new .dmg/.exe>
//
// It installs, uses and removes the app of the computer it runs on, with that person's settings and transcripts. So it
// runs only on a computer GitHub lends for one job (.github/workflows/desktop.yml), never on somebody's own.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';
import type { Browser, Page } from 'playwright-core';
import { wordErrorRate } from '../lib/wer.ts';
import { ROOT, concat, scratch, silence, sleep, suite } from './helpers.ts';
import { fixtureClips } from './meeting.ts';
import { OVERHEAR } from './room/app.ts';
import { Cables, STEADY_CLOCK, micNames } from './room/cables.ts';

const t = suite('installed');
const NAME = 'Live Transcriber';
const MAC = process.platform === 'darwin';
const why = process.env.GITHUB_ACTIONS !== 'true' ? 'it installs and removes the app of this computer, so it runs on GitHub’s only' : Cables.missing();
if (why) {
  t.skip('INST-01', 'the installed app, from its installer to its removal', why);
  t.finish();
  process.exit();
}

const arg = (name: string) => (process.argv.includes(name) ? path.resolve(process.argv[process.argv.indexOf(name) + 1] as string) : null);
const [before, now] = [arg('--before'), arg('--now')];
if (!before || !now) throw new Error('usage: node test/installed.ts --before <installer> --now <installer>');
const OUT = process.env.INSTALLED_OUT ?? scratch('installed'); // the window at each step, and the app's log: for whoever reads a failure
fs.mkdirSync(OUT, { recursive: true });

const HOME = os.homedir();
const APP = MAC ? `/Applications/${NAME}.app` : path.join(process.env.LOCALAPPDATA as string, 'Programs', NAME);
const PROGRAM = MAC ? path.join(APP, 'Contents', 'MacOS', NAME) : path.join(APP, `${NAME}.exe`);
const FILES = path.join(APP, ...(MAC ? ['Contents', 'Resources'] : ['resources']), 'app');
const DATA = MAC ? path.join(HOME, 'Library', 'Application Support', NAME) : path.join(process.env.APPDATA as string, NAME);
const TRANSCRIPTS = path.join(HOME, 'Documents', NAME);
const DEBUGGING = 9333;

const run = async (file: string, args: string[], options: object = {}) => (await promisify(execFile)(file, args, { maxBuffer: 1 << 26, ...options })).stdout.toString().trim();
const powershell = (script: string) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference = 'Stop'; ${script}`]);

async function until(check: () => Promise<boolean> | boolean, ms: number) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(200)) if (await check()) return true;
  return false;
}

// ---------- what a person does outside the app's window ----------

/** Mac: the app dragged from the .dmg to Applications, over an older one. Windows: the installer, next, next, finish. */
async function install(installer: string) {
  if (!MAC) {
    try {
      await run(installer, ['/S'], { timeout: 4 * 60000 }); // it takes a minute and a half
    } catch (err) {
      throw new Error(`the installer did not finish: ${await powershell(`Get-Process | Where-Object { $_.MainWindowTitle -or $_.Name -like 'Live*' -or $_.Name -like 'Un*' } | ForEach-Object { "$($_.Name) $($_.Id) [$($_.MainWindowTitle)]" }`)}`, { cause: err });
    }
    return;
  }
  if (installer.endsWith('.app')) { // the last release, built from its tag for an Intel Mac (desktop.yml)
    fs.rmSync(APP, { recursive: true, force: true });
    return void (await run('ditto', [installer, APP]));
  }
  const disk = path.join(scratch('dmg'), 'disk');
  await run('hdiutil', ['attach', installer, '-nobrowse', '-readonly', '-mountpoint', disk]);
  try {
    fs.rmSync(APP, { recursive: true, force: true });
    await run('ditto', [path.join(disk, `${NAME}.app`), APP]);
  } finally {
    await run('hdiutil', ['detach', disk, '-force']);
  }
}

const ID = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).build.appId as string;
const TCC = path.join(HOME, 'Library/Application Support/com.apple.TCC/TCC.db'); // the Mac's record of what each app may do

/** What the Mac has on record for the app, and what its keeper of permissions said lately: for a refusal nobody asked for. */
const permissions = async () => (MAC ? (await Promise.all([
  run('sqlite3', [TCC, `select service, auth_value, auth_reason, datetime(last_modified, 'unixepoch') from access where client = '${ID}'`]),
  run('bash', ['-c', `log show --last 4m --info --predicate 'process == "tccd"' | grep -i 'microphone\\|${ID}' | cut -c1-400 | tail -n 40`]),
].map((part) => part.catch((err) => String(err))))).join('\n') : '');

/** Answer the system's question about the microphone, as a person does once; on a Mac the Documents folder's too. */
async function allowMicrophone(yes: boolean) {
  if (MAC) {
    const row = (service: string, value: number) => `insert or replace into access (service, client, client_type, auth_value, auth_reason, auth_version, flags) values ('${service}', '${ID}', 0, ${value}, 2, 1, 0);`;
    await run('sqlite3', [TCC, row('kTCCServiceMicrophone', yes ? 2 : 0) + row('kTCCServiceSystemPolicyDocumentsFolder', 2)]);
    await run('killall', ['tccd']).catch(() => {}); // it starts again by itself, and reads the answers anew
  } else {
    await powershell(['', '\\NonPackaged'].map((sub) => {
      const key = `HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone${sub}`;
      return `if (!(Test-Path '${key}')) { New-Item -Path '${key}' -Force | Out-Null }; Set-ItemProperty -Path '${key}' -Name Value -Value ${yes ? 'Allow' : 'Deny'}`;
    }).join('; '));
  }
}

/** Is there internet for the app? Its own program asks, as Node. */
const online = async () => (await run(PROGRAM, ['-e', `fetch('https://github.com', { signal: AbortSignal.timeout(8000) }).then(() => console.log('yes'), () => console.log('no'))`], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })) === 'yes';

/** The cable pulled: the whole Mac (for a minute or two, which GitHub's own connection survives), the app on Windows. */
async function internet(on: boolean) {
  if (MAC) {
    if (on) await run('sudo', ['pfctl', '-d']).catch(() => {});
    else {
      const rules = path.join(scratch('pf'), 'rules');
      fs.writeFileSync(rules, 'set skip on lo0\nblock return out quick all\n');
      await run('sudo', ['pfctl', '-ef', rules]);
    }
  } else if (on) await powershell(`Remove-NetFirewallRule -DisplayName 'no internet for the test' -ErrorAction SilentlyContinue`);
  else await powershell(`New-NetFirewallRule -DisplayName 'no internet for the test' -Direction Outbound -Program '${PROGRAM}' -Action Block | Out-Null`);
}

/** The app's processes that are running. */
async function processes() {
  if (MAC) return (await run('pgrep', ['-f', `${APP}/Contents/`]).catch(() => '')).split('\n').filter(Boolean);
  return (await run('tasklist', ['/fi', `imagename eq ${NAME}.exe`, '/fo', 'csv', '/nh'])).split('\n').filter((line) => line.includes(NAME));
}

/** Cmd+Q on a Mac, the window's × on Windows. Resolves with the seconds it took until nothing of it was left. */
async function quit() {
  const from = Date.now();
  if (MAC) await run('osascript', ['-e', `tell application "${NAME}" to quit`]);
  else await powershell(`Get-Process -Name '${NAME}' | Where-Object MainWindowHandle -ne 0 | ForEach-Object { $_.CloseMainWindow() | Out-Null }`);
  if (!(await until(async () => !(await processes()).length, 20000))) throw new Error(`20 s after quitting, still there: ${(await processes()).join(' ')}`);
  return (Date.now() - from) / 1000;
}

// ---------- the app's window ----------

let steps = 0;
class Installed {
  readonly page: Page;
  readonly readyAfter: number;
  private readonly browser: Browser;

  /** Opened as from the Dock or the desktop, and ready: the model it carries is loaded. */
  static async open(): Promise<Installed> {
    const from = Date.now();
    const flag = `--remote-debugging-port=${DEBUGGING}`;
    if (MAC) await run('open', ['-a', APP, '--args', flag]);
    else spawn(PROGRAM, [flag], { detached: true, stdio: 'ignore' }).unref();
    const listed = async () => {
      try {
        return ((await (await fetch(`http://127.0.0.1:${DEBUGGING}/json/list`)).json()) as { type: string, url: string }[]).some((p) => p.type === 'page' && p.url.startsWith('http://127.0.0.1'));
      } catch {
        return false; // not listening yet
      }
    };
    if (!(await until(listed, 90000))) throw new Error(`the app opened no window within 90 s; running: ${(await processes()).join(' ') || 'nothing'}\n${log().slice(-1500)}`);
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${DEBUGGING}`);
    const page = browser.contexts()[0]?.pages().find((p) => p.url().startsWith('http://127.0.0.1')) as Page;
    try {
      await page.addInitScript(OVERHEAR);
      if (MAC) await page.addInitScript(STEADY_CLOCK);
      await page.reload(); // now with them
      await page.waitForFunction(`document.getElementById('status')?.dataset.state === 'ready'`, null, { timeout: 120000 });
    } catch (err) {
      await page.screenshot({ path: path.join(OUT, 'not-ready.png') }).catch(() => {});
      throw new Error(`the app was not ready within 2 minutes: ${await page.locator('#statusText').textContent()}\n${log().slice(-1500)}`, { cause: err });
    }
    return new Installed(browser, page, (Date.now() - from) / 1000);
  }

  private constructor(browser: Browser, page: Page, readyAfter: number) {
    this.browser = browser;
    this.page = page;
    this.readyAfter = readyAfter;
  }

  async pickMic(name: string) {
    const option = this.page.locator('#mics select').first().locator('option', { hasText: name }).last();
    await option.waitFor({ state: 'attached', timeout: 10000 });
    await this.page.locator('#mics select').first().selectOption((await option.getAttribute('value')) as string);
  }

  recording = async () => (await this.page.locator('#toggleText').textContent()) === 'Stop';
  lines = () => this.page.locator('#transcript .line:not(.partial) .text').allTextContents();
  warning = async () => ((await this.page.locator('#error').isVisible()) ? this.page.locator('#error').innerText() : '');

  async start() {
    await this.page.locator('#toggle').click();
    if (!(await until(this.recording, 15000))) throw new Error(`Start did not start: ${await this.warning()}`);
  }

  /** Until every sentence heard has its text: the model the app carries takes up to 7 s for one on GitHub's computers. */
  async quiet() {
    for (let calm = 0, t0 = Date.now(); calm < 1500 && Date.now() - t0 < 60000; await sleep(100)) calm = (await this.page.evaluate<number>('__room.unfinished.size')) ? 0 : calm + 100;
  }

  /** What the page and the server keep between two launches. */
  kept = () => this.page.evaluate<Record<string, unknown>>(`(async () => {
    const heard = {};
    const ws = new WebSocket('ws://' + location.host + '/ws?mics');
    ws.onmessage = ({ data }) => { const m = JSON.parse(data); heard[m.type] = m; };
    await new Promise((resolve) => { const look = setInterval(() => { if (heard.tuning && heard.micSettings) { clearInterval(look); resolve(); } }, 50); });
    ws.close();
    return { theme: document.documentElement.dataset.theme, mic: document.querySelector('#mics select').selectedOptions[0].text, tuning: heard.tuning.values,
      mode: heard.micSettings.mode, assign: heard.micSettings.assign, profiles: heard.micSettings.profiles };
  })()`);

  async picture(what: string) {
    await this.page.screenshot({ path: path.join(OUT, `${++steps}-${what}.png`) }).catch(() => {});
  }

  async close() {
    await this.picture('at-the-end').catch(() => {});
    await this.browser.close(); // only the connection: the app goes on
    return quit();
  }
}

const log = () => {
  try {
    return fs.readFileSync(path.join(DATA, 'logs', 'server.log'), 'utf8');
  } catch {
    return 'no server.log';
  }
};
const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'base64') : null);
/** The transcripts folder: every file and its content. */
const transcripts = () => Object.fromEntries((fs.existsSync(TRANSCRIPTS) ? fs.readdirSync(TRANSCRIPTS) : []).sort().map((name) => [name, read(path.join(TRANSCRIPTS, name))]));
/** Everything that is the person's own: the rest of the data folder is Chromium's, which has it open. */
const mine = () => ({ ...transcripts(), ...Object.fromEntries(['settings.json', 'profiles.json', '.env.local'].map((name) => [name, read(path.join(DATA, name))])) });
const version = () => JSON.parse(fs.readFileSync(path.join(FILES, 'package.json'), 'utf8')).version as string;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// ---------- the story ----------

const [LONG, MIDDLE, SHORT] = fixtureClips();
const cables = await Cables.start(scratch('cables'));
const [mic] = micNames(['Ana USB mic']) as [string];
/** Somebody says these sentences, half a second apart. */
const speech = (...clips: { samples: Float32Array }[]) => cables.play(cables.mix([concat(silence(0.5), ...clips.flatMap((c) => [c.samples, silence(1)]))]));
const wrong = (said: { text: string }[], lines: string[]) => wordErrorRate(said.map((c) => c.text).join(' '), lines.join(' '));
const percent = (x: number) => `${Math.round(x * 100)} %`;

let app: Installed | null = null;
try {
  await cables.plugMic(mic, 1);
  await cables.hum([-58]);
  await allowMicrophone(true);
  // As on people's computers; GitHub's Windows has long paths switched on.
  if (!MAC) await powershell(`Set-ItemProperty -Path 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\FileSystem' -Name LongPathsEnabled -Value 0`);

  // The version people have, installed and used.
  await install(before);
  const old = version();
  app = await Installed.open();
  await app.pickMic(mic);
  await app.page.locator('header [data-set-theme="sens-light"]').click();
  await app.page.evaluate(`(async () => {
    const ws = new WebSocket('ws://' + location.host + '/ws?mics');
    const made = new Promise((resolve) => (ws.onmessage = ({ data }) => { const m = JSON.parse(data); if (m.type === 'profileDone') resolve(m.id); }));
    await new Promise((resolve) => (ws.onopen = resolve));
    ws.send(JSON.stringify({ type: 'tuning', silenceMs: 1100 }));
    ws.send(JSON.stringify({ type: 'createProfile', name: 'Ana', tuning: { silenceMs: 1300 }, ref: 'test' }));
    ws.send(JSON.stringify({ type: 'micMode', mode: 'perMic' }));
    ws.send(JSON.stringify({ type: 'assign', mic: 0, profile: await made }));
    await new Promise((resolve) => setTimeout(resolve, 500));
    ws.close();
  })()`);
  await app.start();
  await (await speech(LONG)).done;
  await app.quiet();
  await app.page.locator('#toggle').click();
  await app.quiet();
  const oldLines = await app.lines();
  await app.picture('the-version-before');
  t.check('INST-01', 'the last release installs, opens, is ready with the model it carries and writes what is said into its microphone',
    oldLines.length > 0 && wrong([LONG], oldLines) < 0.3, `${old}, ready after ${app.readyAfter.toFixed(0)} s; ${percent(wrong([LONG], oldLines))} of the words wrong: ${oldLines.join(' | ')}`);
  const chosen = await app.kept();
  fs.writeFileSync(path.join(DATA, '.env.local'), '# a key would be here\n');

  // The new one over it. On Windows with the old one open, as people do; a Mac's Finder refuses to replace an open app.
  if (MAC) await app.close();
  const files = mine();
  await install(now);
  // macOS asks about the microphone again after every update: without a certificate, it takes the new app for another one.
  // Until that is answered the app shows no window (seen on GitHub's Mac, 2026-12-24).
  if (MAC) await allowMicrophone(true);
  const [updated, untouched] = [version(), same(mine(), files)];
  const ours = ['desktop/main.ts', 'server.ts', 'public/app.js'].filter((f) => fs.readFileSync(path.join(FILES, f), 'utf8') !== fs.readFileSync(path.join(ROOT, f), 'utf8'));
  app = null;
  // The next update has to move these files on Windows, whose installer stops at paths of 260 characters: 1.1.0 had
  // longer ones and could not be updated (desktop/build/installer.nsh). The folders before them take up to 80.
  const longest = (fs.readdirSync(APP, { recursive: true }) as string[]).reduce((a, b) => (b.length > a.length ? b : a), '');
  const entries = MAC ? '' : await powershell(`@(Get-ItemProperty HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\* | Where-Object DisplayName -like '${NAME}*').DisplayName -join ', '; @("$env:USERPROFILE\\Desktop\\${NAME}.lnk", "$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs\\${NAME}.lnk") | ForEach-Object { (New-Object -ComObject WScript.Shell).CreateShortcut($_).TargetPath }`);
  t.check('INST-02', `the new version installs over it${MAC ? '' : ' while it is open'}: the app is the new one, once, and the transcripts, settings, profiles and key file are untouched; no path in it is too long for the next update`,
    !ours.length && untouched && longest.length <= 180 && (MAC || (entries.split(/\r?\n/)[0] === `${NAME} ${updated}` && entries.split(/\r?\n/).slice(1).every((target) => target === PROGRAM))),
    `${old} → ${updated}; ${Object.keys(files).length} files of the person${untouched ? ' as they were' : ' CHANGED'}${ours.length ? `; still the old ${ours.join(', ')}` : ''}; the longest path ${longest.length} characters${longest.length > 180 ? `: ${longest}` : ''}${entries && `; ${entries.replace(/\s*\r?\n/g, ', ')}`}`);

  app = await Installed.open();
  if (!(await until(async () => !(await app!.page.locator('#mics option', { hasText: 'not connected' }).count()), 10000))) console.log('a mic is still “not connected”');
  const still = await app.kept();
  await app.start();
  await (await speech(MIDDLE)).done;
  await app.quiet();
  await app.page.locator('#toggle').click();
  await app.quiet();
  const goesOn = await app.lines();
  await app.picture('after-the-update');
  const after = mine();
  t.check('INST-03', 'the updated app opens with the theme, microphone, settings and profile chosen in the old one, and goes on writing, into a new file; the old transcripts are as they were',
    same(still, chosen) && wrong([MIDDLE], goesOn) < 0.3 && Object.keys(files).filter((f) => f.endsWith('.txt')).every((f) => after[f] === files[f]) && Object.keys(after).length > Object.keys(files).length,
    `${same(still, chosen) ? `kept: ${still.theme}, ${still.mic}, ${(still.profiles as unknown[]).length} profile` : `before ${JSON.stringify(chosen)}, now ${JSON.stringify(still)}`}; ${percent(wrong([MIDDLE], goesOn))} of the words wrong${wrong([MIDDLE], goesOn) < 0.3 ? '' : `: ${goesOn.join(' | ') || 'nothing written'}\n${log().slice(-1800)}`}`);

  // Quit in the middle of a sentence.
  await app.page.locator('#clear').click();
  await app.start();
  const cut = await speech(LONG);
  await sleep(4500);
  const took = await app.close();
  app = null;
  cut.stop();
  const newest = Object.keys(transcripts()).filter((f) => f.endsWith('.txt')).at(-1) as string;
  const last = fs.readFileSync(path.join(TRANSCRIPTS, newest), 'utf8').trim().split('\n').at(-1) ?? '';
  t.check('INST-04', `closed (${MAC ? 'Cmd+Q' : 'the window’s ×'}) while somebody talks: what they had said is the last line of the transcript, and nothing of the app is left running (DESK-08)`,
    /numesc/i.test(last) && took < 14, `${last}; gone after ${took.toFixed(1)} s`);

  // A computer that never had it, without internet.
  fs.renameSync(DATA, `${DATA} before`);
  await internet(false);
  try {
    const reached = await online();
    app = await Installed.open();
    await app.pickMic(mic);
    await app.start();
    await (await speech(LONG, SHORT)).done;
    await app.quiet();
    await app.page.locator('#toggle').click();
    await app.quiet();
    const lines = await app.lines();
    await app.picture('first-time-offline');
    const downloaded = fs.existsSync(path.join(DATA, 'models')) ? fs.readdirSync(path.join(DATA, 'models')) : [];
    t.check('INST-05', 'the first time on a computer without internet: ready with the model it carries, and it writes what is said; nothing is downloaded (DESK-03)',
      !reached && wrong([LONG, SHORT], lines) < 0.3 && !downloaded.length && !(await app.warning()),
      `${reached ? 'THERE WAS INTERNET; ' : ''}ready after ${app.readyAfter.toFixed(0)} s; ${percent(wrong([LONG, SHORT], lines))} of the words wrong; ${downloaded.join(', ') || 'nothing'} downloaded; ${await app.warning()}`);
    await app.close();
    app = null;
  } finally {
    await internet(true);
  }

  // The system's microphone permission refused.
  await allowMicrophone(false);
  app = await Installed.open();
  await app.page.locator('#toggle').click();
  await until(async () => Boolean(await app!.warning()), 15000);
  const words = await app.warning();
  await app.picture('microphone-refused');
  t.check('INST-06', 'the microphone refused in the system’s settings: Start says so, and where to allow it on this system (DESK-06)',
    words.includes('Microphone access was blocked') && words.includes(MAC ? 'System Settings' : 'Settings') && !words.includes('address bar') && !(await app.recording()), words || 'no message');
  await app.close();
  app = null;
  await allowMicrophone(true);

  // Removed: the person's own files stay.
  if (!MAC) {
    const mineBefore = transcripts();
    await run(path.join(APP, `Uninstall ${NAME}.exe`), ['/S']);
    const gone = await until(() => !fs.existsSync(PROGRAM), 60000);
    t.check('INST-07', 'uninstalled: the app is gone, the transcripts stay', gone && same(transcripts(), mineBefore), `${gone ? 'gone' : 'still there'}; ${Object.keys(mineBefore).length} files of transcripts`);
  }
} catch (err: any) {
  await app?.picture('broke-off');
  t.check('INST-RUN', 'the installed app’s test ran to its end', false, `${err.stack ?? err}\ndevices: ${(await cables.devices().catch(() => [])).join(', ')}\n${await permissions()}`);
} finally {
  await internet(true).catch(() => {});
  fs.writeFileSync(path.join(OUT, 'server.log'), log());
  await cables.stop();
}
t.finish();
process.exit();
