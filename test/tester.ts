// The real desktop app in the hands of a tester who decides the next step from what is on the screen: Claude, playing a
// person (.claude/skills/tester/SKILL.md), or anybody at a terminal. The app stays open between the commands, in a
// virtual meeting room where people talk into its microphones (test/room/), with folders of its own.
//
//   node test/tester.ts open [--people 2]        the app on a new computer, with this many people and mics in the room
//   node test/tester.ts look                     what is on the screen: a picture, and its words as a screen reader has them
//   node test/tester.ts click "Start" [2]        what a person would press, by its words (the 2nd, when there are several)
//   node test/tester.ts choose "Microphone 1" "Bogdan jack mic"     in a menu, by the menu's name
//   node test/tester.ts type "Name" "Ana"        into a field, by its name
//   node test/tester.ts press Tab [3]            a key, and where the keyboard is then
//   node test/tester.ts slide "Volume" 40        a slider to a value, with the arrow keys
//   node test/tester.ts menu Help "User manual"  the app's own menu
//   node test/tester.ts say 1:2 2:3@4            person 1 says sentence 2, and person 2 sentence 3 at second 4; it goes on meanwhile
//   node test/tester.ts unplug 2 | plug 2        somebody's mic
//   node test/tester.ts window 2                 look at and use another window of the app (look lists them)
//   node test/tester.ts size 800 600             the window's size
//   node test/tester.ts answer yes | no          a question the app asks in a box of its own
//   node test/tester.ts files | log | wait 5 | close
//
// Linux only (the sound card is PulseAudio's); without a screen it makes one with xvfb-run.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Dialog, Locator, Page } from 'playwright-core';
import { ROOT, scratch, sleep } from './helpers.ts';
import { MICS, Room, fixtureClips, meetingFrom } from './meeting.ts';
import { DesktopApp } from './room/app.ts';
import { SoundCard } from './room/sound.ts';

const STATE = path.join(os.tmpdir(), 'live-transcriber-tester.json'); // where the open app listens
const NAMES = ['Ana USB mic', 'Bogdan jack mic', 'Clara wireless mic', 'Dan table mic'];
const [command = 'help', ...args] = process.argv.slice(2);

const usage = () => fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n');

/** One command to the app that is open; what it answers is printed. */
async function ask(words: string[]) {
  if (!fs.existsSync(STATE)) throw new Error('no app is open: node test/tester.ts open');
  const { port } = JSON.parse(fs.readFileSync(STATE, 'utf8')) as { port: number };
  const answer = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body: JSON.stringify(words) }).catch(() => {
    fs.rmSync(STATE, { force: true });
    throw new Error('the app that was open is gone: node test/tester.ts open');
  });
  console.log(await answer.text());
  if (!answer.ok) process.exitCode = 1;
}

if (command === 'room') await hold(Number(args[0]));
else if (command === 'open') {
  const missing = process.platform === 'linux' ? SoundCard.missing() : 'the tester needs Linux';
  if (missing) throw new Error(missing);
  if (fs.existsSync(STATE)) await ask(['close']).catch(() => {});
  const people = args.includes('--people') ? args[args.indexOf('--people') + 1] : '2';
  const log = path.join(os.tmpdir(), 'live-transcriber-tester.log');
  const out = fs.openSync(log, 'w');
  const self = [process.execPath, fileURLToPath(import.meta.url), 'room', people];
  const [program, ...rest] = process.env.DISPLAY ? self : ['xvfb-run', '-a', '-s', '-screen 0 1920x1200x24', ...self];
  spawn(program, rest, { cwd: ROOT, detached: true, stdio: ['ignore', out, out] }).unref();
  for (const t0 = Date.now(); !fs.existsSync(STATE); await sleep(200)) {
    if (Date.now() - t0 > 90000) throw new Error(`the app did not open:\n${fs.readFileSync(log, 'utf8').slice(-2000)}`);
  }
  await ask(['look']);
} else if (command === 'help') console.log(usage());
else await ask([command, ...args]);

// ---------- the process that keeps the app and the room ----------

async function hold(people: number) {
  const dir = scratch('tester');
  const shots = path.join(dir, 'pictures');
  fs.mkdirSync(shots);
  const card = await SoundCard.start(dir);
  for (let n = 1; n <= people; n++) await card.plugMic(NAMES[n - 1], n);
  await card.plugSpeaker('Laptop speakers');
  await card.makeDefault('mic', NAMES[0]);
  await card.makeDefault('speaker', 'Laptop speakers');
  await card.hum(MICS.slice(0, people).map(({ noiseDb, gainDb }) => noiseDb + gainDb));
  const app = await DesktopApp.open(dir, card.env);
  // What the app would have the system open (a folder, the manual, a website) is said, not opened.
  await app.app.evaluate(({ shell }) => {
    const asked: string[] = [];
    Object.assign(globalThis, { asked });
    shell.openPath = async (what: string) => (asked.push(what), '');
    shell.openExternal = async (what: string) => void asked.push(what);
  });
  const clips = fixtureClips();
  const pages = () => app.app.windows();
  let page: Page = app.page;
  let taken = 0;
  let question: Dialog | null = null; // the page stands still until it is answered
  const watched = new Set<Page>();
  const watch = () => pages().filter((p) => !watched.has(p)).forEach((p) => {
    watched.add(p);
    p.on('dialog', (d) => (question = d));
  });
  watch();
  app.app.on('window', watch);

  /** What a person would press or fill in, by its words; several: the n-th. */
  const find = async (words: string, n?: string, roles = ['button', 'menuitem', 'menuitemradio', 'checkbox', 'radio', 'link', 'tab', 'switch']): Promise<Locator> => {
    for (const exact of [true, false]) {
      const all: Locator[] = [];
      for (const role of roles) all.push(...await page.getByRole(role as 'button', { name: words, exact }).all());
      const seen = (await Promise.all(all.map(async (l) => ((await l.isVisible()) ? l : null)))).filter((l) => l !== null);
      if (seen.length === 1 || (n && seen[Number(n) - 1])) return seen[n ? Number(n) - 1 : 0];
      if (seen.length > 1) throw new Error(`${seen.length} are called "${words}": say which, 1 to ${seen.length} (from the top)`);
    }
    const texts = page.getByText(words, { exact: true });
    if (await texts.count() && await texts.first().isVisible()) return texts.nth(n ? Number(n) - 1 : 0);
    throw new Error(`nothing on the screen is called "${words}"`);
  };
  const look = async () => {
    if (question) return `The app asks, in a box: "${question.message()}" (${question.type()}). answer yes | no`;
    await app.lookAtDevices().catch(() => {});
    const picture = path.join(shots, `${String(++taken).padStart(3, '0')}.png`);
    await page.screenshot({ path: picture });
    const all = await Promise.all(pages().map(async (p, i) => `${p === page ? '→' : ' '} window ${i + 1}: ${await p.title()} (${await p.evaluate<string>('innerWidth + "×" + innerHeight')})`));
    const opened = await app.app.evaluate(() => (globalThis as unknown as { asked: string[] }).asked.splice(0));
    return [`picture: ${picture}`, ...all, ...opened.map((what) => `the system was asked to open ${what}`), ...app.errors.splice(0).map((e) => `the page reported an error: ${e}`),
      '', await page.locator('body').ariaSnapshot()].join('\n');
  };
  /** The words on a control, for a slider or a menu found by its label. */
  const labelled = (name: string, role: 'combobox' | 'slider' | 'textbox', n?: string) => find(name, n, [role]);
  let talkEnds = 0;

  const commands: Record<string, (...words: string[]) => Promise<string>> = {
    look,
    click: async (words, n) => {
      await (await find(words, n)).click({ timeout: 4000 });
      await sleep(500);
      return question ? look() : `clicked "${words}"`;
    },
    choose: async (name, option, n) => {
      const menu = await labelled(name, 'combobox', n);
      const options = await menu.locator('option:not([disabled])').allTextContents();
      const wanted = options.find((o) => o === option) ?? options.find((o) => o.includes(option));
      if (!wanted) throw new Error(`"${name}" offers ${options.join(' | ')}`);
      await menu.selectOption({ label: wanted });
      await sleep(500);
      return `"${name}" is now ${wanted}`;
    },
    type: async (name, text, n) => {
      const field = await labelled(name, 'textbox', n);
      await field.click();
      await field.fill('');
      await field.pressSequentially(text, { delay: 30 });
      return `"${name}" has "${await field.inputValue()}"`;
    },
    press: async (key, times = '1') => {
      for (let i = 0; i < Number(times); i++) await page.keyboard.press(key);
      await sleep(400);
      // Where the keyboard is now, which a person sees by the frame around it.
      const at = await page.evaluate<string>(`(() => { const e = document.activeElement; const r = e?.getBoundingClientRect(); const over = r && document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        return !e || e === document.body ? 'nothing' : (e.getAttribute('aria-label') ?? e.labels?.[0]?.innerText ?? e.innerText ?? e.id).trim().split('\\n')[0] + ' (' + (e.getAttribute('role') ?? e.localName) + (e === over || e.contains(over) || over?.contains(e) ? ')' : ', not in sight)'); })()`).catch(() => 'nothing: the window is gone');
      return `pressed ${key}${times === '1' ? '' : ` ${times} times`}; the keyboard is on ${at}`;
    },
    slide: async (name, to, n) => {
      const slider = await labelled(name, 'slider', n);
      await slider.focus();
      for (let i = 0, at = Number(await slider.inputValue()); i < 300 && at !== Number(to); i++) {
        await slider.press(at > Number(to) ? 'ArrowLeft' : 'ArrowRight');
        const next = Number(await slider.inputValue());
        if (next === at || (at < Number(to)) !== (next < Number(to))) break; // its end, or its steps pass over the value
        at = next;
      }
      return `"${name}" is at ${await slider.inputValue()}`;
    },
    menu: async (...labels) => (await app.menu(...labels), await sleep(800), `pressed ${labels.join(' › ')}`),
    say: async (...lines) => {
      let end = 0;
      const said = lines.map((line) => {
        const [, person, sentence, at] = /^(\d):(\d)(?:@([\d.]+))?$/.exec(line) ?? [];
        const clip = clips[Number(sentence) - 1];
        if (!clip || Number(person) > people) throw new Error(`${line}: person 1–${people}, a colon, sentence 1–${clips.length}, and @second if you like:\n${clips.map((c, i) => `${i + 1}: ${c.text}`).join('\n')}`);
        const start = at ? Number(at) : end + 0.8;
        end = Math.max(end, start + clip.samples.length / 16000);
        return { person: Number(person) - 1, start, clip };
      });
      await card.play(card.mix(Room.render(meetingFrom(said, { mics: people }), { hush: true })));
      talkEnds = Date.now() + end * 1000;
      return said.map((s) => `at ${s.start.toFixed(1)} s person ${s.person + 1} says: ${s.clip.text}`).join('\n') + `\n(${end.toFixed(1)} s, going on now)`;
    },
    unplug: async (n) => (await card.unplug(NAMES[Number(n) - 1]), await app.lookAtDevices(), `${NAMES[Number(n) - 1]} is unplugged`),
    plug: async (n) => (await card.plugMic(NAMES[Number(n) - 1], Number(n)), await app.lookAtDevices(), `${NAMES[Number(n) - 1]} is plugged in`),
    window: async (n) => {
      if (!pages()[Number(n) - 1]) throw new Error(`there are ${pages().length} windows`);
      page = pages()[Number(n) - 1];
      await page.bringToFront();
      return look();
    },
    size: async (width, height) => {
      const title = await page.title();
      await app.app.evaluate(({ BrowserWindow }, to) => BrowserWindow.getAllWindows().find((w) => w.getTitle() === to.title)?.setContentSize(to.width, to.height), { title, width: Number(width), height: Number(height) });
      await sleep(400);
      return `the window is ${await page.evaluate<string>('innerWidth + "×" + innerHeight')}`;
    },
    answer: async (word) => {
      if (!question) throw new Error('the app asks nothing');
      const asked = question;
      question = null;
      await (word === 'yes' ? asked.accept() : asked.dismiss());
      await sleep(400);
      return `answered ${word}`;
    },
    files: async () => Object.entries(app.files()).map(([name, file]) => `${name} (${fs.statSync(file).size} bytes)${name.endsWith('.txt') ? `\n${fs.readFileSync(file, 'utf8')}` : ''}`).join('\n') || 'the transcripts folder is empty',
    log: async () => app.log().split('\n').slice(-40).join('\n'),
    wait: async (seconds) => (await sleep(seconds === 'talk' ? Math.max(0, talkEnds - Date.now()) + 2500 : Number(seconds) * 1000), 'waited'),
    close: async () => {
      setTimeout(leave, 100);
      return 'closed';
    },
  };
  const leave = async () => {
    fs.rmSync(STATE, { force: true });
    await Promise.race([app.close().catch(() => {}), sleep(40000)]);
    card.stop();
    process.exit();
  };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const [name, ...words] = JSON.parse(body) as string[];
    try {
      if (!commands[name]) throw new Error(`no command "${name}": ${Object.keys(commands).join(', ')}`);
      if (question && !['answer', 'look', 'close'].includes(name)) throw new Error(await look());
      if (page.isClosed()) page = pages()[0];
      res.end(await commands[name](...words));
    } catch (err: any) {
      res.writeHead(400).end(String(err.message).split('\nCall log')[0]);
    }
  });
  server.listen(0, '127.0.0.1', () => fs.writeFileSync(STATE, JSON.stringify({ port: (server.address() as import('node:net').AddressInfo).port, pid: process.pid })));
  app.app.on('close', () => {
    fs.rmSync(STATE, { force: true });
    card.stop();
    process.exit();
  });
}
