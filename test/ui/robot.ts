// A robot user: it presses, types and plugs at random with real mouse and keyboard input while the server sends random
// news, and after every step it checks the rules that must always hold (RULES below), whatever a person does. The other
// UI tests check the paths somebody thought of; this one finds the paths nobody did (the Model menu's piled-up headers
// of 2026-11, and the Copy button that stayed "Copied", are its two first catches).
//
//   npm run test:robot                              (or: npx electron test/ui/robot.ts; needs ELECTRON_RUN_AS_NODE unset)
//   ROBOT_SEEDS=7 ROBOT_STEPS=400 npm run test:robot      the same presses again, as a report names them
//   ROBOT_SEEDS=new npm run test:robot                    presses no run has made yet (the full tier does this)
//   ROBOT_SEEDS=new ROBOT_MINUTES=60 npm run test:robot   the same for an hour (nightly.yml does this)
//
// Everything is random but seeded: a seed gives the same choices again, as far as the page's own timing allows.
import { app, BrowserWindow, session } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, startServer, speakers, saveWav, scratch, sleep, suite, fakeServer } from '../helpers.ts';
import { random } from '../meeting.ts';
import { config, modelFile } from '../../lib/config.ts';
import { tuningFrom, TUNING } from '../../lib/tuning.ts';
import { MODELS, SILERO_VAD, isInstalled } from '../../lib/models.ts';
import { spokenOrder } from '../../web/order.ts';
import type { FakeServer } from '../../types/test.ts';

/** A final line the stand-in server sent, and what the page must show for it. */
interface Said {
  connection: number;
  id: number;
  start: number;
  text: string;
}

/** What the page shows, as LOOK (below) reads it. */
interface Look {
  /** The rules the page breaks by itself, in words. */
  broken: string[];
  finals: string[];
  partials: string[];
  recording: boolean;
  /** Mics chosen in the menus that are plugged in. */
  mics: number;
  cleared: number;
  /** When this document was opened: another value means the page was loaded again. */
  opened: number;
  copyLabel: string;
  copyEnabled: boolean;
}

/** One thing a person could press or type in now, as TARGET (below) found it. */
interface Target {
  what: string;
  kind: 'press' | 'choose' | 'type' | 'none';
  x: number;
  y: number;
  /** What lies over it, when a click would not reach it. */
  cover: string | null;
  /** Covered by a part of the page that is meant to lie on top (Settings, the projector). */
  behind: boolean;
}

const OUT = process.env.UI_OUT ?? scratch('robot');
fs.mkdirSync(OUT, { recursive: true });
const FRESH = process.env.ROBOT_SEEDS === 'new';
const SEEDS = FRESH ? [1, 2, 3, 4].map(() => Math.floor(Math.random() * 1e6)) : (process.env.ROBOT_SEEDS ?? '1,2,3').split(',').map(Number);
const STEPS = Number(process.env.ROBOT_STEPS ?? 250);
const MINUTES = Number(process.env.ROBOT_MINUTES ?? 0); // new seeds, one after the other, for this long
const SETTLE = 40; // every so many steps the robot stops, lets the page come to rest and checks more
const VOICES = scratch('robot-voices');
const { A, B } = speakers();
saveWav(path.join(VOICES, 'a.wav'), A);
saveWav(path.join(VOICES, 'b.wav'), B);
saveWav(path.join(VOICES, 'c.wav'), A);
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.on('window-all-closed', () => {}); // between two seeds no window is open: without a listener Electron quits
const t = suite('robot');

/**
 * Runs in the page: reads it and checks the rules it can judge alone. Every rule here is planted broken once by
 * UI-ROBOT-02, so a rule that stops working is noticed.
 */
const LOOK = `(() => {
  const broken = [];
  const shown = (e) => e.checkVisibility({ opacityProperty: false, visibilityProperty: true }) && e.getBoundingClientRect().width > 0;
  const twice = (list) => list.find((x, i) => list.indexOf(x) !== i);
  const nameOf = (e) => e.id || e.getAttribute('aria-label') || e.closest('label, .field')?.querySelector('span')?.textContent.trim() || e.className;
  for (const menu of document.querySelectorAll('select')) {
    const groups = [...menu.querySelectorAll('optgroup')];
    for (const g of groups) if (!g.children.length) broken.push('menu ' + nameOf(menu) + ': an empty group "' + g.label + '"');
    const group = twice(groups.map((g) => g.label));
    if (group !== undefined) broken.push('menu ' + nameOf(menu) + ': the group "' + group + '" is there twice');
    const entry = twice([...menu.options].map((o) => o.value));
    if (entry !== undefined) broken.push('menu ' + nameOf(menu) + ': the entry "' + entry + '" is there twice');
  }
  const id = twice([...document.querySelectorAll('[id]')].map((e) => e.id));
  if (id !== undefined) broken.push('two elements with the id ' + id);
  if (document.documentElement.scrollWidth > innerWidth + 1) broken.push('the page is wider than its window (' + document.documentElement.scrollWidth + ' > ' + innerWidth + ')');
  for (const b of document.querySelectorAll('button')) {
    if (!shown(b)) continue;
    if (!b.textContent.trim() && !b.getAttribute('aria-label') && !b.title) broken.push('a button without a name (' + b.outerHTML.slice(0, 80) + ')');
    if (b.scrollWidth > b.clientWidth + 2 && getComputedStyle(b).overflow !== 'visible') broken.push('the text of the button "' + b.textContent.trim() + '" is cut off');
  }
  const odd = document.body.innerText.match(/.{0,30}(\\bundefined\\b|\\bNaN\\b|\\bnull\\b|\\[object ).{0,20}/);
  if (odd) broken.push('the page shows "' + odd[0].trim() + '"');
  if (document.querySelector('[data-robot]')) broken.push('typed text became part of the page (HTML)');
  const texts = (sel) => [...document.querySelectorAll(sel)].map((e) => e.textContent);
  const present = new Set((window.__fake?.present ?? []));
  return {
    broken,
    finals: texts('#transcript .line:not(.partial) .text'),
    partials: texts('#transcript .line.partial .text'),
    recording: document.getElementById('toggleText').textContent === 'Stop',
    mics: [...document.querySelectorAll('#mics select')].filter((s, i) => (i === 0 && !s.value) || present.has(s.value)).length,
    cleared: window.__cleared ?? 0,
    opened: performance.timeOrigin,
    copyLabel: document.getElementById('copy').textContent,
    copyEnabled: !document.getElementById('copy').disabled,
  };
})()`;

/**
 * Runs in the page: one of the controls a person sees and can use now, scrolled into view. First a part of the page
 * (`part`, 0 to 1), then a control in it (`at`), so that Settings' many sliders do not get nearly every press.
 */
const TARGET = (part: number, at: number, along: number) => `(() => {
  const CONTROLS = 'button, select, input, [role=radio]';
  const stage = document.getElementById('stage');
  const drawer = document.getElementById('settings');
  const usable = (e) => !e.disabled && e.checkVisibility({ visibilityProperty: true }) && e.getBoundingClientRect().width > 0
    && e.dataset.action !== 'fullscreen'; // a hidden test window has no full screen
  // The projector and the open Settings lie over the rest: a person presses what is on top, mostly.
  const layer = !drawer.hidden ? drawer : !stage.hidden ? stage : document;
  let list = [...layer.querySelectorAll(CONTROLS)].filter(usable);
  if (layer === drawer && ${along} < 0.3) list = [...document.querySelectorAll(CONTROLS)].filter(usable);
  if (${along} < 0.8) list = list.filter((e) => e.id !== 'clear'); // seldom, so that transcripts grow long
  const parts = [...Map.groupBy(list, (e) => e.closest('.theme-pick, .theme-tiles, .actions, .mic-list, section, .stage-toolbar, .drawer-head') ?? document.body).values()];
  list = parts[Math.floor(${part} * parts.length)] ?? [];
  const el = list[Math.floor(${at} * list.length)];
  if (!el) return { what: 'nothing', kind: 'none', x: 0, y: 0, cover: null, behind: false };
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  window.__target = el;
  const box = el.getBoundingClientRect();
  const slider = el.type === 'range';
  const x = Math.round(box.left + box.width * (slider ? 0.05 + 0.9 * ${along} : 0.5));
  const y = Math.round(box.top + box.height / 2);
  const hit = document.elementFromPoint(x, y);
  const reached = hit && (hit === el || el.contains(hit) || hit.closest('label')?.contains(el));
  const name = el.id || el.getAttribute('aria-label') || el.dataset.action || el.dataset.setTheme || el.dataset.micMode
    || (el.tagName === 'BUTTON' ? el.textContent : el.closest('label, .field')?.querySelector('span')?.textContent)?.trim().slice(0, 30) || el.className;
  return {
    what: el.tagName.toLowerCase() + ' "' + name + '"',
    kind: el.tagName === 'SELECT' ? 'choose' : el.tagName === 'INPUT' && (el.type === 'text' || el.type === 'search') ? 'type' : 'press',
    x, y,
    cover: reached ? null : hit ? hit.outerHTML.slice(0, 100) : 'nothing: it is outside the window',
    // An open profile menu lies over what is under it until it is closed, as the drawer and the projector do.
    behind: Boolean(hit && !reached && [drawer, stage, document.querySelector('.mic-menu')].some((top) => top?.contains(hit) && !top.contains(el))),
  };
})()`;

/** Names a person could type: Romanian letters, another alphabet, HTML, a very long one, spaces only. */
const NAMES = ['Ana', 'Ștefan Țurcanu', '李雷 🎤', '<b data-robot>Ion</b>', '"><img data-robot src=x>', 'x'.repeat(300), '   ', "O'Neill & fiii", ''];
const SIZES: [number, number][] = [[1200, 840], [1500, 950], [860, 620], [720, 560], [390, 800]];
const KEYS = ['p', 't', 'l', '+', '-', 'Escape', 'Tab', 'Tab', 'Enter', 'Space'];

interface Fault {
  rule: string;
  step: number;
  after: string[];
}

/** The page in a hidden window, with real input: what the robot sees and does. */
class Person {
  readonly win: BrowserWindow;
  readonly errors: string[] = [];
  readonly rnd: () => number;
  constructor(rnd: () => number, args: string[] = []) {
    this.rnd = rnd;
    this.win = new BrowserWindow({
      width: 1200,
      height: 840,
      show: false,
      webPreferences: {
        // As test/ui/run.ts: the preload replaces the page's microphone APIs.
        preload: path.join(ROOT, 'test', 'ui', 'preload.cjs'),
        contextIsolation: false,
        sandbox: false,
        backgroundThrottling: false, // as the desktop app's windows
        disableHtmlFullscreenWindowResize: true, // the projector's full screen stays inside the hidden window
        additionalArguments: [`--ui-speakers=${VOICES}`, ...args],
      },
    });
    this.win.webContents.debugger.attach('1.3');
    this.win.webContents.setWindowOpenHandler(() => ({ action: 'deny' })); // the desktop app opens its own windows
    this.win.webContents.on('console-message', (e) => {
      if (e.level === 'error' && !/WebSocket connection|ERR_CONNECTION/.test(e.message)) this.errors.push(`an error in the page: ${e.message.split('\n')[0]}`);
    });
    this.win.webContents.on('render-process-gone', (_e, d) => this.errors.push(`the page's process ended: ${d.reason}`));
  }

  /** The page's answer. A page that gives none in 30 s stands still: said so, instead of waiting with it. */
  js<T = any>(code: string): Promise<T> {
    let timer: NodeJS.Timeout;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`the page gave no answer in 30 s to: ${code.trim().slice(0, 100)}`)), 30000);
    });
    return Promise.race([this.win.webContents.executeJavaScript(code), late]).finally(() => clearTimeout(timer));
  }

  pick<T>(list: readonly T[]): T {
    return list[Math.floor(this.rnd() * list.length)] as T;
  }

  /** Counts Clear, however it is pressed, and answers the page's questions (a real confirm() would wait for a person). */
  prepare(yes: boolean) {
    return this.js(`window.__cleared = 0; window.__asked = []; window.confirm = (q) => (window.__asked.push(q), ${yes});
      document.addEventListener('click', (e) => { if (e.target.closest('#clear')) window.__cleared++; }, true); true`);
  }

  async ready() {
    for (const t0 = Date.now(); Date.now() - t0 < 10000; await sleep(50)) {
      if (await this.js(`document.getElementById('status')?.dataset.state === 'ready' && document.querySelectorAll('#mics select').length > 0`).catch(() => false)) return true;
    }
    return false;
  }

  /**
   * Moves the mouse there, and waits until the page knows. Through Chromium's debugger, which hands the move over at
   * once: sendInputEvent leaves it until the next frame, and a hidden window with nothing to paint may draw none for
   * seconds. Its answer can stay out (a page that loads meanwhile), so it is not waited for longer than 300 ms.
   */
  async point(x: number, y: number) {
    const told = this.win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }).catch(() => {});
    await Promise.race([told, sleep(300)]);
  }

  async press(x: number, y: number) {
    await this.point(x, y);
    for (const type of ['mouseDown', 'mouseUp'] as const) this.win.webContents.sendInputEvent({ type, x, y, button: 'left', clickCount: 1 });
  }

  key(keyCode: string) {
    this.win.webContents.sendInputEvent({ type: 'keyDown', keyCode });
    if (keyCode.length === 1) this.win.webContents.sendInputEvent({ type: 'char', keyCode });
    else if (keyCode === 'Enter' || keyCode === 'Space') this.win.webContents.sendInputEvent({ type: 'char', keyCode: keyCode === 'Enter' ? '\u000d' : ' ' });
    this.win.webContents.sendInputEvent({ type: 'keyUp', keyCode });
  }

  /** Uses one control as a person would; a fault when it is there, enabled, and cannot be reached. */
  async use(): Promise<{ what: string; fault?: string }> {
    const [part, at, along] = [this.rnd(), this.rnd(), this.rnd()];
    let target = await this.js<Target>(TARGET(part, at, along));
    if (target.kind === 'none') return { what: 'nothing to press' };
    if (target.cover) {
      // A panel still sliding in, or the projector's controls faded out until the mouse moves: a person waits a moment.
      for (const dx of [8, 0]) await this.point(target.x + dx, target.y); // two: a move to where it already is moves nothing
      await sleep(400);
      const again = await this.js<Target>(TARGET(part, at, along));
      if (again.behind) return { what: `${again.what}, behind another panel` };
      if (again.cover && again.what === target.what) return { what: `${again.what}, out of reach`, fault: `${again.what} is shown and enabled but cannot be pressed: ${again.cover}` };
      if (again.cover || again.kind === 'none') return { what: `${again.what}, gone meanwhile` };
      target = again;
    }
    if (target.kind === 'choose') {
      // The system draws an open menu, outside the page: the choice is made here as the page is told of it.
      const chosen = await this.js<string>(`(() => { const s = window.__target; const o = [...s.options].filter((x) => !x.disabled); const v = o[Math.floor(${this.rnd()} * o.length)];
        if (!v) return ''; s.focus(); s.value = v.value; for (const e of ['input', 'change']) s.dispatchEvent(new Event(e, { bubbles: true })); return v.textContent; })()`);
      return { what: `${target.what} → ${chosen.slice(0, 30)}` };
    }
    await this.press(target.x, target.y);
    if (target.kind === 'type') {
      const name = this.pick(NAMES);
      this.win.webContents.focus();
      this.win.webContents.selectAll();
      if (name) await this.win.webContents.insertText(name);
      return { what: `${target.what}: typed ${JSON.stringify(name.slice(0, 24))}` };
    }
    if (this.rnd() < 0.25) {
      await sleep(80); // pressed twice, as people do
      await this.press(target.x, target.y);
      return { what: `${target.what}, twice` };
    }
    return { what: target.what };
  }

  reload(): Promise<void> {
    return new Promise((resolve) => {
      this.win.webContents.once('did-finish-load', () => resolve());
      this.win.webContents.reload();
    });
  }

  /** A mic pulled out or put back; one always stays. */
  plug() {
    const id = this.pick(['mic-a', 'mic-b', 'mic-c']);
    return this.js<string>(`(() => { const f = window.__fake; const has = f.present.includes('${id}'); const mics = f.present.filter((x) => x.startsWith('mic-'));
      if (has && mics.length === 1) return 'the last mic stays in';
      f.present = has ? f.present.filter((x) => x !== '${id}') : [...f.present, '${id}'];
      const t = f.tracks['${id}']; if (has && t?.readyState === 'live') { t.stop(); t.dispatchEvent(new Event('ended')); }
      navigator.mediaDevices.dispatchEvent(new Event('devicechange')); return (has ? 'pulled out ' : 'put back ') + '${id}'; })()`);
  }

  resize() {
    const [w, h] = this.pick(SIZES);
    this.win.setContentSize(w, h);
    return `window ${w}×${h}`;
  }

  /** What a person does next, news from the server aside. */
  async act(): Promise<{ what: string; fault?: string; reloaded?: boolean }> {
    const r = this.rnd();
    if (r < 0.75) return this.use();
    if (r < 0.8) {
      this.key('Escape'); // more often than by chance: out of Settings and the projector, where the most controls are
      return { what: 'key Escape' };
    }
    if (r < 0.88) {
      const k = this.pick(KEYS);
      this.key(k);
      return { what: `key ${k}` };
    }
    if (r < 0.93) return { what: await this.plug() };
    if (r < 0.985) return { what: this.resize() };
    return { what: 'reload', reloaded: true };
  }

  close() {
    this.win.destroy();
  }
}

/** The stand-in server's side: random news, and an answer to what the page asks (a model chosen or downloaded). */
class News {
  readonly srv: FakeServer;
  readonly rnd: () => number;
  models = [['a', 'recommended', true], ['b', 'other', true], ['c', 'other', false]].map(([id, tier, installed]) => ({
    id: `model-${id}`, label: `Model ${id}`, engine: 'transcribe.cpp', tier, reason: `reason ${id}`, size: '1 GB', download: '1 GB', notes: `Notes ${id}.`, cloud: false, installed, progress: null as number | null,
  }));

  active = 'model-a';
  said: Said[] = [];
  live = new Map<number, { id: number; start: number; text: string }>(); // per mic, on this connection
  connection = 0;
  nextId = 1;
  clock = 0;
  count = 0;
  private read = 0; // of srv.received

  constructor(srv: FakeServer, rnd: () => number) {
    this.srv = srv;
    this.rnd = rnd;
  }

  /** A connection opened since the last step: ids and times start again, and it is told the models. */
  follow() {
    if (this.srv.connections() === this.connection) return;
    this.connection = this.srv.connections();
    this.nextId = 1;
    this.clock = 0;
    this.live.clear();
    this.tellModels();
    this.srv.send({ type: 'status', state: 'ready', message: 'ready', model: this.active, detector: 'silero', language: 'ro' });
  }

  tellModels() {
    this.srv.send({ type: 'models', active: this.active, models: this.models });
  }

  use(id: string) {
    this.active = id;
    this.srv.send({ type: 'status', state: 'loading', message: 'Loading', model: id, language: 'ro' });
    this.tellModels();
    this.srv.send({ type: 'status', state: 'ready', message: 'ready', model: id, language: 'ro' });
  }

  /** Answers what the page asked since the last step. */
  answer() {
    for (; this.read < this.srv.received.length; this.read++) {
      const msg = this.srv.received[this.read];
      const model = this.models.find((m) => m.id === msg?.id);
      if (msg?.type === 'select' && model) this.use(model.id);
      if (msg?.type === 'install' && model) model.progress ??= 0;
    }
  }

  send(mics: number): string {
    const mic = Math.floor(this.rnd() * Math.max(1, mics));
    const kinds: Record<string, () => void> = {
      line: () => {
        this.clock += this.rnd() * 6;
        // The live line's sentence, or one that had none; the rest of a cut sentence starts before the lines around it.
        const { id, start } = this.live.get(mic) ?? { id: this.nextId++, start: Math.max(0, this.clock - this.rnd() * 8) };
        this.live.delete(mic);
        const text = `Propoziția ${++this.count}.`;
        this.said.push({ connection: this.connection, id, start, text });
        this.srv.send({ type: 'final', id, mic, text, start, end: Math.max(start, this.clock) + 1, model: this.active, ms: 100 });
      },
      live: () => {
        this.clock += this.rnd();
        const now = this.live.get(mic) ?? { id: this.nextId++, start: this.clock, text: '' };
        now.text = `text viu ${++this.count}`;
        this.live.set(mic, now);
        this.srv.send({ type: 'partial', id: now.id, mic, text: now.text, start: now.start });
      },
      'a cough': () => {
        const now = this.live.get(mic) ?? { id: this.nextId++, start: this.clock };
        this.live.delete(mic);
        this.srv.send({ type: 'final', id: now.id, mic, text: '', start: now.start, end: now.start + 0.3, model: this.active, ms: 50 });
      },
      speaking: () => this.srv.send({ type: 'vad', mic, speaking: this.rnd() < 0.5 }),
      download: () => {
        const m = this.models[2] as (typeof this.models)[number];
        if (m.progress === null) return;
        m.progress = Math.min(1, m.progress + 0.34);
        if (m.progress < 1) return this.srv.send({ type: 'progress', id: m.id, progress: m.progress });
        Object.assign(m, { progress: null, installed: true });
        this.use(m.id);
      },
      'another window chose a model': () => this.use(this.rnd() < 0.5 ? 'model-a' : 'model-b'),
      'the connection drops': () => {
        this.live.clear(); // the page takes back the sentences that were still being spoken
        this.srv.drop();
      },
      behind: () => this.srv.send({ type: 'behind', seconds: Math.floor(this.rnd() * 200) }),
      'on time again': () => this.srv.send({ type: 'behind', seconds: 0 }),
      'a problem': () => this.srv.send({ type: 'error', message: 'A test problem.' }),
      file: () => this.srv.send({ type: 'file', kind: 'text', path: 'transcripts/robot.txt', name: 'robot' }),
    };
    const often = ['line', 'line', 'line', 'line', 'live', 'live', 'live', 'download', 'download'];
    const all = [...often, ...Object.keys(kinds)];
    const kind = all[Math.floor(this.rnd() * all.length)] as string;
    (kinds[kind] as () => void)();
    return `server: ${kind}`;
  }

  /** The final lines the page must show, in the order they were spoken. */
  finals() {
    return [...this.said].sort(spokenOrder).map((l) => l.text);
  }
}

const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
/** In a few words, how the page's lines differ from what was said. */
function difference(page: string[], said: string[]) {
  const lost = said.filter((x) => !page.includes(x));
  const extra = page.filter((x) => !said.includes(x));
  return lost.length ? `${lost.length} of ${said.length} lines are missing` : extra.length ? `${extra.length} lines nobody said are there` : page.length !== said.length ? 'a line is there twice' : 'the lines are not in speaking order';
}

/** One robot, one seed, against the stand-in server. */
async function robot(seed: number, steps: number): Promise<{ faults: Fault[]; steps: number; lines: number }> {
  const rnd = random(seed * 7919); // spread: neighbouring small seeds start alike
  const values = tuningFrom(config);
  const srv = await fakeServer({ greet: [{ type: 'tuning', values, defaults: values, ranges: TUNING } as any] });
  const person = new Person(rnd);
  const news = new News(srv, rnd);
  const faults = new Map<string, Fault>();
  const trail: string[] = [];
  let lines = 0;
  let step = 0;
  const fault = async (rule: string) => {
    const kind = rule.replace(/\d+/g, '#');
    if (faults.has(kind)) return; // once each: a fault that stays would fill the report
    faults.set(kind, { rule, step, after: trail.slice(-6) });
    await person.win.webContents.capturePage().then((img) => fs.writeFileSync(path.join(OUT, `robot-${seed}-step-${step}.png`), img.toPNG())).catch(() => {});
  };
  let cleared = 0;
  let opened = 0;
  const arrive = async () => {
    if (!(await person.ready())) return void (await fault('the page did not become ready within 10 s'));
    await person.prepare(true);
    opened = await person.js('performance.timeOrigin');
    cleared = 0;
    news.said = [];
    news.follow();
  };
  /** The page against what was sent to it, waiting up to 2 s: messages take a moment, and a busy computer longer. */
  const agree = async (): Promise<Look | null> => {
    let look: Look | null = null;
    for (const t0 = Date.now(); ; await sleep(60)) {
      look = await person.js<Look>(LOOK).catch(() => null);
      if (look && look.cleared !== cleared) {
        cleared = look.cleared;
        news.said = [];
        news.live.clear();
      }
      const partials = [...news.live.values()].map((l) => l.text);
      if (look && same(look.finals, news.finals()) && same([...look.partials].sort(), partials.sort())) return look;
      if (Date.now() - t0 > 2000) {
        if (!look) await fault('the page does not answer');
        else if (!same(look.finals, news.finals())) await fault(`the transcript: ${difference(look.finals, news.finals())}`);
        else await fault(`live lines on the page: ${look.partials.length}, being spoken: ${partials.length}`);
        return look;
      }
    }
  };
  try {
    await person.win.loadURL(srv.url);
    await arrive();
    let look = (await agree()) as Look;
    for (step = 1; step <= steps; step++) {
      if (rnd() < 0.35 && srv.connections() === news.connection) {
        try {
          trail.push(news.send(look?.mics ?? 1));
        } catch {
          trail.push('server: nobody connected');
        }
      } else {
        const did = await person.act();
        trail.push(did.what);
        if (did.fault) await fault(did.fault);
        if (did.reloaded) {
          await person.reload();
          await arrive();
        }
      }
      if (trail.at(-1) === 'server: the connection drops') {
        for (const t0 = Date.now(); srv.connections() === news.connection && Date.now() - t0 < 5000; ) await sleep(100);
        if (srv.connections() === news.connection) await fault('the page did not connect again within 5 s');
      }
      await sleep(40);
      news.answer();
      news.follow();
      look = (await agree()) as Look;
      if (!look) break;
      lines = Math.max(lines, look.finals.length);
      for (const rule of look.broken) await fault(rule);
      for (const rule of person.errors.splice(0)) await fault(rule);
      if (look.opened !== opened) {
        await fault('the page loaded itself again');
        await arrive();
      }
      if (step % SETTLE === 0) {
        await sleep(1500);
        const rest = await person.js<Look>(LOOK);
        if (rest.copyLabel !== 'Copy') await fault(`the Copy button says "${rest.copyLabel}" 1.5 s after the last press`);
        if (rest.finals.length) {
          await person.js(`document.getElementById('copy').click(); document.getElementById('download').click(); true`);
          await sleep(300);
          const [copied, saved] = await person.js<[string, string]>(`[window.__clipboard ?? '', window.__download ?? '']`);
          const plain = (text: string) => text.trim().split('\n').map((l) => l.replace(/^\[[\d:]+\] /, '').replace(/^Mic \d: /, ''));
          if (!same(plain(copied), news.finals())) await fault(`Copy: ${difference(plain(copied), news.finals())}`);
          if (!same(plain(saved), news.finals())) await fault(`Download: ${difference(plain(saved), news.finals())}`);
          await sleep(1300);
        }
        const before = srv.sequence.filter((x) => x === 'audio').length;
        await sleep(600);
        const heard = srv.sequence.filter((x) => x === 'audio').length - before;
        const now = await person.js<Look>(LOOK);
        if (!rest.recording && !now.recording && heard > 1) await fault(`the button says Start, but the page sends audio (${heard} chunks in 0.6 s)`);
        if (rest.recording && now.recording && now.mics > 0 && heard === 0) await fault('the button says Stop, but the page sends no audio');
      }
    }
  } catch (err: any) {
    await fault(`the run stopped: ${err.message.split('\n')[0]}`);
  } finally {
    fs.writeFileSync(path.join(OUT, `robot-${seed}.txt`), trail.map((x, i) => `${i + 1} ${x}`).join('\n'));
    person.close();
    await srv.close();
  }
  return { faults: [...faults.values()], steps: step - 1, lines };
}

/**
 * One robot against the real server, which hears the fake mics' voices, answers every button itself and saves the
 * transcript. The rules the page can judge alone hold after every step; at the end the page and the saved .txt have the
 * same lines, and the server printed no error of its own.
 */
async function meeting(seed: number, steps: number): Promise<{ faults: string[]; lines: number }> {
  // A models folder with only the small model, so that no press loads a large one; a download is always declined.
  const models = scratch('robot-models');
  const small = MODELS.find((m) => m.id === 'parakeet-ro-110m') as (typeof MODELS)[number];
  for (const file of [small.file as string, SILERO_VAD.file]) fs.copyFileSync(modelFile(file), path.join(models, file), fs.constants.COPYFILE_FICLONE);
  const server = await startServer({ model: small.id, env: { MODELS_DIR: models } });
  const rnd = random(seed * 7919);
  const person = new Person(rnd);
  const trail: string[] = [];
  const faults = new Set<string>();
  const check = async (step: number) => {
    const look = await person.js<Look>(LOOK);
    for (const rule of [...look.broken, ...person.errors.splice(0)]) faults.add(`step ${step}: ${rule} (after ${trail.slice(-4).join(' | ')})`);
    return look;
  };
  const click = (sel: string) => person.js(`document.querySelector(${JSON.stringify(sel)}).click(); true`);
  try {
    await person.win.loadURL(server.url);
    await person.ready();
    await person.prepare(false);
    await click('#toggle');
    for (let step = 1; step <= steps; step++) {
      const did = await person.act();
      trail.push(did.what);
      if (did.fault) faults.add(`step ${step}: ${did.fault}`);
      if (did.reloaded) {
        await person.reload();
        if (!(await person.ready())) faults.add(`step ${step}: the page did not become ready within 10 s`);
        await person.prepare(false);
      }
      await sleep(100);
      await check(step);
    }
    // One more recording on ordinary settings, so that there is something to compare whatever the robot left behind.
    // The robot's last Start may still be opening its mics, the button saying Start all the while, and a press just as
    // they open stops that recording instead of starting one (GitHub's Mac, 2026-12-23). So as a person would: press,
    // look whether the button changed, press again if it has not after 15 s (that Mac needed 5 s to open two mics); done
    // once it has stayed so for 1.5 s. The two people say their sentences again and again from here on: said once, they
    // were nearly over before such a computer listened, and 1.7 s of them gave no words (2026-12-24).
    const record = async (on: boolean) => {
      const from = Date.now();
      for (let held = 0, pressed = 0; held < 5; await sleep(300)) {
        const { recording } = await check(steps);
        held = recording === on ? held + 1 : 0;
        if (held || Date.now() - pressed < 15000) continue;
        if (Date.now() - from > 60000) return void faults.add(`after the robot, the recording could not be ${on ? 'started' : 'stopped'} within a minute`);
        await click('#toggle');
        pressed = Date.now();
      }
    };
    await person.js(`(() => { const f = window.__fake; f.again = true; f.present = f.devices.map((d) => d.deviceId); navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
      document.querySelector('[data-mic-mode="shared"]').click(); document.getElementById('tuningReset').click();
      for (const b of document.querySelectorAll('#levels .muted .mute')) b.click(); return true; })()`);
    await record(false);
    const had = (await check(steps)).finals.length;
    await record(true);
    const started = Date.now();
    while (Date.now() - started < 30000 && (await check(steps)).finals.length === had) await sleep(300);
    await record(false);
    let look = await check(steps);
    const stopped = Date.now();
    for (let calm = 0; calm < 8; await sleep(300)) { // 2.4 s with nothing new
      const next = await check(steps);
      calm = next.partials.length || next.finals.length !== look.finals.length ? 0 : calm + 1;
      look = next;
      if (Date.now() - stopped < 30000) continue;
      faults.add(`30 s after the last Stop the page is not at rest: ${look.recording ? 'recording' : 'stopped'}, ${look.finals.length} lines, not finished: ${look.partials.join(' | ') || 'none'}; the server: ${server.log().trim().split('\n').slice(-6).join(' / ')}`);
      break;
    }
    // The page and the file, until they agree: on a slow computer a last sentence can still be on its way to both.
    const file = async () => {
      const name = /([\w.-]+\.txt)/.exec(await person.js<string>(`document.getElementById('file').textContent`))?.[1];
      return { name, saved: name ? fs.readFileSync(path.join(server.transcripts, name), 'utf8').split('\n').filter(Boolean).map((l) => l.replace(/^\[[\d:]+\] (Mic \d: )?/, '')) : [] };
    };
    let { name, saved } = await file();
    while (!same(look.finals, saved) && Date.now() - stopped < 60000) {
      await sleep(500);
      look = await check(steps);
      ({ name, saved } = await file());
    }
    if (look.finals.length <= had) {
      const shown = await person.js<string>(`JSON.stringify({ status: document.getElementById('statusText').textContent, start: !document.getElementById('toggle').disabled, mics: [...document.querySelectorAll('#mics select')].map((x) => x.selectedOptions[0]?.text),
        levels: [...document.querySelectorAll('#levels .level')].map((l) => l.innerText.replace(/\\s+/g, ' ')), error: document.getElementById('error').textContent, behind: document.getElementById('behind').hidden ? '' : document.getElementById('behind').textContent })`);
      faults.add(`after the robot, a recording on ordinary settings gave no line in ${Math.round((Date.now() - started) / 1000)} s; the page: ${shown}; the server: ${server.log().trim().split('\n').slice(-6).join(' / ')}`);
    }
    if (!same(look.finals, saved)) faults.add(`the page has ${look.finals.length} lines and the saved ${name ?? 'transcript'} ${saved.length}: ${difference(saved, look.finals)}`);
    const own = server.log().split('\n').find((l) => /\b(TypeError|ReferenceError|RangeError|Unhandled)\b/.test(l));
    if (own) faults.add(`the server printed: ${own.slice(0, 200)}`);
    return { faults: [...faults], lines: look.finals.length };
  } finally {
    fs.writeFileSync(path.join(OUT, `robot-real-${seed}.txt`), trail.map((x, i) => `${i + 1} ${x}`).join('\n'));
    fs.writeFileSync(path.join(OUT, `robot-real-${seed}-server.log`), server.log());
    person.close();
    await server.stop();
    fs.rmSync(models, { recursive: true, force: true });
  }
}

const tell = (seed: number, f: Fault) => `seed ${seed}, step ${f.step}: ${f.rule} (after ${f.after.join(' | ')})`;

app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((wc, p, cb) => cb(true));
  session.defaultSession.setPermissionCheckHandler(() => true);
  session.defaultSession.setSpellCheckerLanguages([]); // Chromium would fetch a spelling dictionary from Google (as desktop/main.ts)
  try {
    // ---------- the rules themselves: each one broken on purpose, once ----------
    if (!FRESH) {
      const srv = await fakeServer();
      const person = new Person(random(1));
      await person.win.loadURL(srv.url);
      await person.ready();
      const clean = await person.js<Look>(LOOK);
      const planted: [string, RegExp, string][] = [
        ['a header left behind in a menu', /empty group/, `document.getElementById('model').prepend(Object.assign(document.createElement('optgroup'), { label: 'Recommended' }))`],
        ['a group twice', /group "X" is there twice/, `for (let i = 0; i < 2; i++) { const g = Object.assign(document.createElement('optgroup'), { label: 'X' }); g.append(new Option('x' + i, 'x' + i)); document.getElementById('model').append(g); }`],
        ['an entry twice', /entry "same" is there twice/, `for (let i = 0; i < 2; i++) document.getElementById('speaker').add(new Option('Same', 'same'))`],
        ['an id twice', /two elements with the id copy/, `document.body.append(Object.assign(document.createElement('i'), { id: 'copy' }))`],
        ['something wider than the window', /wider than its window/, `document.body.append(Object.assign(document.createElement('div'), { style: 'width: 3000px; height: 1px' }))`],
        ['a button without a name', /button without a name/, `document.querySelector('.controls').append(Object.assign(document.createElement('button'), { style: 'width: 40px; height: 20px' }))`],
        ['a button too narrow for its text', /"Settings" is cut off/, `Object.assign(document.getElementById('openSettings').style, { width: '30px', minWidth: '0', overflow: 'hidden', whiteSpace: 'nowrap' })`],
        ['a value that is missing', /the page shows ".*undefined/, `document.getElementById('error').hidden = false; document.getElementById('error').textContent = 'Mic undefined'`],
        ['typed HTML that became real', /typed text became part of the page/, `document.getElementById('empty').innerHTML = '<b data-robot>Ion</b>'`],
      ];
      const missed: string[] = [];
      for (const [what, rule, code] of planted) {
        await person.win.loadURL(srv.url);
        await person.ready();
        await person.js(`(() => { ${code}; })()`);
        const { broken } = await person.js<Look>(LOOK);
        if (broken.length !== 1 || !rule.test(broken[0] as string)) missed.push(`${what}: ${broken.join('; ') || 'not noticed'}`);
      }
      // A sheet of glass over Start: the button is there and enabled, and no click reaches it.
      await person.win.loadURL(srv.url);
      await person.ready();
      await person.js(`document.body.append(Object.assign(document.createElement('div'), { style: 'position: fixed; inset: 0; z-index: 9999' })); true`);
      const blocked = await person.use();
      if (!/cannot be pressed/.test(blocked.fault ?? '')) missed.push(`a control under glass: ${blocked.what}`);
      person.close();
      await srv.close();
      t.check('UI-ROBOT-02', `the robot's own rules: a clean page breaks none, and each of ${planted.length + 1} faults put in on purpose is named by its rule and no other`,
        clean.broken.length === 0 && missed.length === 0, [...clean.broken, ...missed].join('; '));
    }

    // ---------- the robot against the stand-in server ----------
    const runs: string[] = [];
    const faults: string[] = [];
    let steps = 0;
    const until = Date.now() + MINUTES * 60000;
    for (let i = 0; i < SEEDS.length || (FRESH && Date.now() < until && faults.length < 5); i++) {
      const seed = SEEDS[i] ?? Math.floor(Math.random() * 1e6);
      const r = await robot(seed, STEPS);
      steps += r.steps;
      runs.push(`seed ${seed}: ${r.steps} steps, up to ${r.lines} lines`);
      faults.push(...r.faults.map((f) => tell(seed, f)));
    }
    t.check(FRESH ? 'UI-ROBOT-04' : 'UI-ROBOT-01', `${steps} random presses, keys, typed names, unplugged mics, window sizes and server messages${FRESH ? ', new ones on every run' : ''}: after each, no rule is broken`,
      faults.length === 0, [...faults, runs.join('; ')].join('\n    '));

    // ---------- the robot against the real server ----------
    const small = MODELS.find((m) => m.id === 'parakeet-ro-110m') as (typeof MODELS)[number];
    const title = 'the robot against the real server, with two people talking: no rule is broken, a recording afterwards works, the page and the saved .txt have the same lines, no error in the server';
    if (!isInstalled(small)) t.skip('UI-ROBOT-03', title, `${small.label} is not installed`);
    else {
      const [seed] = SEEDS as [number];
      const r = await meeting(seed, Math.min(STEPS, 150));
      t.check('UI-ROBOT-03', title, r.faults.length === 0, [...r.faults, `seed ${seed}: ${r.lines} lines`].join('\n    '));
    }
  } catch (err: any) {
    t.check('UI-RUN', 'the robot run finished', false, err.stack);
  } finally {
    fs.rmSync(VOICES, { recursive: true, force: true });
    console.log(`\nsteps and screenshots: ${OUT}`);
    t.finish();
    app.exit((process.exitCode ?? 0) as number);
  }
});
