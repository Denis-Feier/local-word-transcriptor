// The desktop app as a person has it: its real windows on the screen, pressed with a real mouse (Playwright clicks where
// a button is, and fails when something covers it), its real microphones and its own server and model.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { _electron } from 'playwright-core';
import type { ElectronApplication, Page } from 'playwright-core';
import { ROOT, sleep } from '../helpers.ts';
import { STEADY_CLOCK } from './cables.ts';

/** One finished line of the transcript, as the server sent it (times in the session's seconds) and the page shows it. */
export interface HeardLine {
  mic: number;
  start: number;
  end: number;
  text: string;
}

/** A line as it is on the screen. mic: 1–4, or null when lines have no labels (one mic). */
export interface ShownLine {
  mic: number | null;
  text: string;
  overlap: boolean;
  partial: boolean;
}

export const ELECTRON = createRequire(import.meta.url)('electron') as unknown as string; // in Node this is the path to the Electron binary
export const ROOT_ARGS = process.platform === 'linux' && process.getuid?.() === 0 ? ['--no-sandbox'] : []; // Chromium refuses its sandbox to root

/**
 * Runs in the page before its own code: what goes over its connection to the server. The 100 ms chunks of sound it sent
 * are the session's clock. (Playwright reports the same messages, but up to a second late while the computer is busy.)
 * And how long each mic was perfectly silent in them: every mic of the room has its noise all the time, so that is sound
 * the computer lost on the way from the mic, while the clock went on (4 ms of zeros or more).
 */
export const OVERHEAR = `{
  const room = window.__room = { chunks: 0, finals: [], unfinished: new Set(), silent: [0, 0, 0, 0], lost: [] };
  window.WebSocket = class extends WebSocket {
    constructor(...args) {
      super(...args);
      room.chunks = 0;
      room.unfinished.clear();
      this.addEventListener('message', ({ data }) => {
        const msg = JSON.parse(data);
        if (msg.type === 'vad' && msg.speaking) room.unfinished.add(msg.id);
        if (msg.type !== 'final') return;
        room.unfinished.delete(msg.id);
        if (msg.text) room.finals.push({ mic: msg.mic ?? 0, start: msg.start, end: msg.end, text: msg.text });
      });
    }
    send(data) {
      if (typeof data !== 'string') {
        room.chunks++;
        const mics = new Uint32Array(data, 0, 1)[0];
        const samples = new Float32Array(data, 4);
        for (let mic = 0, each = samples.length / mics; mic < mics; mic++) {
          for (let i = mic * each, zeros = 0; i <= (mic + 1) * each; i++) {
            if (i < (mic + 1) * each && !samples[i]) zeros++;
            else {
              if (zeros >= 64) {
                room.silent[mic] += zeros / 16000;
                const at = (room.chunks - 1) / 10 + (i - mic * each - zeros) / 16000;
                const last = room.lost.findLast((x) => x.mic === mic);
                if (last && at - last.to < 0.05) last.to = at + zeros / 16000;
                else room.lost.push({ mic, from: at, to: at + zeros / 16000 });
              }
              zeros = 0;
            }
          }
        }
      }
      super.send(data);
    }
  };
}`;

export class DesktopApp {
  readonly app: ElectronApplication;
  readonly page: Page;
  readonly dir: string;
  readonly env: Record<string, string>;
  readonly errors: string[] = []; // the page's own

  /** dir holds everything the app keeps; opened again with the same one, it is the same person's app. */
  static async open(dir: string, env: Record<string, string> = {}): Promise<DesktopApp> {
    const all: Record<string, string | undefined> = {
      ...process.env,
      MODEL: 'parakeet-ro-110m',
      DEBUG: '1',
      SETTINGS_FILE: path.join(dir, 'settings.json'),
      PROFILES_FILE: path.join(dir, 'profiles.json'),
      TRANSCRIPTS_DIR: path.join(dir, 'transcripts'),
      CALIBRATION_DIR: path.join(dir, 'calibration'),
      ENV_FILE: '/dev/null',
      ...env,
    };
    for (const name of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'ELEVENLABS_API_KEY', 'LT_TEST']) delete all[name];
    const app = await _electron.launch({
      executablePath: ELECTRON,
      // The virtual screen has no graphics chip: without the flag, Chromium imitates one on the processor.
      args: [...ROOT_ARGS, ...(process.platform === 'linux' ? ['--disable-gpu'] : []), `--user-data-dir=${path.join(dir, 'data')}`, ROOT],
      env: all as Record<string, string>,
      cwd: ROOT,
      timeout: 60000,
    });
    const page = await app.firstWindow({ timeout: 60000 });
    const it = new DesktopApp(app, page, dir, all as Record<string, string>);
    await page.addInitScript(OVERHEAR);
    if (process.platform === 'darwin') await page.addInitScript(STEADY_CLOCK);
    await page.reload(); // now with it
    await page.waitForFunction(`document.getElementById('status').dataset.state === 'ready'`, null, { timeout: 90000 });
    return it;
  }

  private constructor(app: ElectronApplication, page: Page, dir: string, env: Record<string, string>) {
    this.app = app;
    this.page = page;
    this.dir = dir;
    this.env = env;
    page.on('pageerror', (err) => this.errors.push(String(err)));
    page.on('console', (message) => message.type() === 'error' && this.errors.push(message.text()));
  }

  /** Where the session is now: its clock, and how many lines there are. What came after is since(mark). */
  mark = () => this.page.evaluate<{ at: number, lines: number }>(`({ at: __room.chunks / 10, lines: __room.finals.length })`);
  /** How many seconds of sound are missing since start(): about 0, unless the computer could not keep up. */
  missing = () => this.page.evaluate<number>('(performance.now() - __room.since) / 1000 - (__room.chunks - __room.from) / 10');
  /** How long each mic (from 0) sent nothing at all so far, in seconds: muted, not connected, or its sound lost on the way. */
  silent = () => this.page.evaluate<number[]>('[...__room.silent]');
  /** Each piece of a mic's sound lost since the mark, in words: which mic (from 1), how long, and when after the mark. */
  lost = (mark: { at: number }) => this.page.evaluate<string[]>(`__room.lost.filter((x) => x.from >= ${mark.at}).map((x) => \`mic\${x.mic + 1} \${(x.to - x.from).toFixed(2)} s at \${(x.from - ${mark.at}).toFixed(1)}\`)`);
  since = (mark: { lines: number }) => this.page.evaluate<HeardLine[]>(`__room.finals.slice(${mark.lines})`);

  /**
   * Wait until every sentence begun is written, and none has begun for a moment. A slow computer needs its time (GitHub's
   * Mac now and then 20 s for one sentence): given up only when a minute passes in which none is finished.
   */
  async quiet(ms = 1200) {
    const from = Date.now();
    let moved = from;
    let last = -1;
    for (let calm = 0; calm < ms && Date.now() - moved < 60000; await sleep(100)) {
      const left = await this.page.evaluate<number>('__room.unfinished.size');
      if (left !== last) [last, moved] = [left, Date.now()];
      calm = left ? 0 : calm + 100;
    }
    if (Date.now() - from > 15000) console.log(`  waited ${Math.round((Date.now() - from) / 1000)} s for the last words${last ? `, ${last} never came` : ''}`);
  }

  shown = () => this.page.evaluate<ShownLine[]>(`[...document.querySelectorAll('#transcript .line')].map((el) => ({
    mic: el.dataset.mic ? Number(el.dataset.mic) : null,
    text: el.querySelector('.text').textContent,
    overlap: el.classList.contains('overlap'),
    partial: el.classList.contains('partial'),
  }))`);

  /** Choose a device by name in the n-th mic menu (1: Mic 1; the one after the last mic adds one), or 'None'. */
  async pickMic(n: number, name: string) {
    await this.pick(this.page.locator('#mics select').nth(n - 1), name);
  }

  async pickSpeaker(name: string) {
    await this.pick(this.page.locator('#speaker'), name);
  }

  /**
   * The speaker's volume, in %, with the arrow keys (5 % each). Its slider is on the page only once the speaker has
   * opened: before that nothing takes the keys, and on a busy computer the volume stayed as it was (GitHub, 2026-12-24).
   */
  async setVolume(to: number) {
    const slider = this.page.locator('#speakerVolume');
    await slider.waitFor({ state: 'visible', timeout: 15000 });
    for (let at = Number(await slider.inputValue()); at !== to; at = Number(await slider.inputValue())) await slider.press(at > to ? 'ArrowLeft' : 'ArrowRight');
  }

  private async pick(menu: ReturnType<Page['locator']>, name: string) {
    const option = menu.locator('option', { hasText: name });
    await option.last().waitFor({ state: 'attached', timeout: 5000 });
    await menu.selectOption((await option.last().getAttribute('value')) as string);
  }

  recording = async () => (await this.page.locator('#toggleText').textContent()) === 'Stop';

  /** Press Start and wait until the mics are open and heard. */
  async start() {
    await this.page.locator('#toggle').click();
    await this.page.waitForFunction(`document.getElementById('toggleText').textContent === 'Stop'`, null, { timeout: 10000 });
    for (const { at } = await this.mark(); (await this.mark()).at < at + 0.5;) await sleep(50);
    await this.page.evaluate('Object.assign(__room, { since: performance.now(), from: __room.chunks }); 0');
  }

  /** Press Stop and wait for the last words. */
  async stop() {
    await this.page.locator('#toggle').click();
    await this.quiet();
  }

  /** The n-th mic's Mute or Unmute. */
  async mute(n: number) {
    await this.page.locator('#levels .mute').nth(n - 1).click();
  }

  /** How far each mic's meter is out, 0–100. */
  meters = () => this.page.evaluate<number[]>(`[...document.querySelectorAll('#levels .meter-fill')].map((el) => parseFloat(el.style.width) || 0)`);

  /** The state beside each mic's meter: listening, speech, muted, not connected, no sound. */
  states = async () => (await this.page.locator('#levels .speaking').allTextContents()).map((state) => state.trim());
  warning = async () => ((await this.page.locator('#error').isVisible()) ? this.page.locator('#error').innerText() : '');

  /**
   * Chromium asks the system which devices there are. On a real computer the system announces a device that comes or
   * goes; PulseAudio's software devices are announced by nobody (it is udev that does it), so the test asks instead.
   */
  async lookAtDevices() {
    if (process.platform !== 'linux') return; // a Mac and Windows do announce theirs
    await this.page.evaluate(`navigator.mediaDevices.enumerateDevices().then(() => {})`);
  }

  /** The transcripts folder: every file and its text (.wav: its size). */
  files() {
    const folder = path.join(this.dir, 'transcripts');
    return Object.fromEntries((fs.existsSync(folder) ? fs.readdirSync(folder) : []).sort().map((name) => [name, path.join(folder, name)]));
  }

  /** The newest transcript's lines, without their times: "Mic 2: …" or the text alone. */
  written() {
    const newest = Object.entries(this.files()).filter(([name]) => name.endsWith('.txt')).at(-1);
    return newest ? fs.readFileSync(newest[1], 'utf8').split('\n').filter(Boolean).map((l) => l.replace(/^\[[\d:]+\] /, '')) : [];
  }

  /** An entry of the app's menu, pressed as a person would, by its words: menu('File', 'Quit'). */
  menu = (...labels: string[]) => this.app.evaluate(({ Menu }, path) => {
    let items = Menu.getApplicationMenu()?.items ?? [];
    let found: Electron.MenuItem | undefined;
    for (const label of path) {
      found = items.find((item) => item.label.replace('&', '') === label || item.role === label.toLowerCase());
      items = found?.submenu?.items ?? [];
    }
    if (!found) throw new Error(`no menu entry ${path.join(' › ')}`);
    found.click();
  }, labels);

  /** What the app's server printed (DEBUG=1: each sentence, and what became of it). */
  log = () => fs.readFileSync(path.join(this.dir, 'data', 'logs', 'server.log'), 'utf8').trim();

  async close() {
    await this.app.close();
  }
}
