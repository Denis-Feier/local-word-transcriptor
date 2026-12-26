// Do the tests notice a bug? This puts bugs into a copy of the app, one at a time, and runs the tests that should notice
// (TESTING.md §7.10). A bug nobody notices is a hole in the tests, not in the app: write the test that is missing.
//
//   npm run test:planted                          the bugs in the list below, each one noticed or not (hours, alone)
//   node test/run-all.ts --only planted           the same; PLANTED_PART=2/6 takes a sixth of them (GitHub, weekly.yml)
//   PLANTED_ONLY=PLANT-07,PLANT-12                 only these
//   PLANTED_NEW=20 PLANTED_SEED=7                 also 20 small changes at places nobody chose, in the server's code
//
// The app itself is never touched: everything happens in a scratch copy, which is removed at the end. macOS and Linux.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { parse, type Node } from 'acorn';
import { ROOT, scratch, suite } from './helpers.ts';

/** A bug as a developer could make it. `find` stands once in `file`; `suites`: which of run-all.ts should notice, the quickest first. */
export interface Planted { id: string; what: string; file: string; find: string; put: string; suites: string[] }

export const PLANTED: Planted[] = [
  // ---------- the text ----------
  { id: 'PLANT-01', what: 'ţ with a cedilla stays in the text', file: 'lib/text.ts', find: ".replace(/ţ/g, 'ț')", put: '', suites: ['unit'] },
  { id: 'PLANT-02', what: 'sentences Whisper invents on silence are written', file: 'lib/text.ts', find: 'sentence && !isHallucination(sentence)', put: 'sentence', suites: ['unit'] },
  { id: 'PLANT-03', what: 'live words already shown are taken back', file: 'lib/steady.ts', find: 'this.shown.push(...added);', put: 'this.shown = words.slice(0, b + agreed);', suites: ['unit'] },
  { id: 'PLANT-04', what: 'lines are in the order they were finished, not spoken', file: 'web/order.ts', find: ' || a.start - b.start || a.id - b.id', put: ' || a.id - b.id', suites: ['unit', 'protocol', 'ui'] },
  // ---------- when a sentence begins and ends ----------
  { id: 'PLANT-05', what: 'a sentence ends after half of the pause chosen in Settings', file: 'lib/segmenter.ts', find: 'Math.round(silenceMs / FRAME_MS)', put: 'Math.round(silenceMs / 2 / FRAME_MS)', suites: ['unit'] },
  { id: 'PLANT-06', what: 'the first sound of each sentence is cut off', file: 'lib/segmenter.ts', find: 'this.preRoll.length > this.preRollFrames', put: 'this.preRoll.length > 1', suites: ['unit'] },
  { id: 'PLANT-07', what: 'Stop in the middle of a sentence loses it', file: 'lib/segmenter.ts', find: 'this.silentRun = Math.max(this.silentRun, KEEP_TAIL_FRAMES);\n    this.#end();', put: 'this.frames = null;', suites: ['unit'] },
  { id: 'PLANT-08', what: 'the pause slider does nothing', file: 'lib/tuning.ts', find: 'if (t.silenceMs !== undefined) config.vad.silenceMs = t.silenceMs;', put: '', suites: ['unit'] },
  { id: 'PLANT-09', what: 'each change of mics leaves voice detectors in memory', file: 'lib/session.ts', find: 'for (const { segmenter } of this.mics) segmenter.detector.release?.();', put: '', suites: ['unit'] },
  // ---------- whose sentence it is ----------
  { id: 'PLANT-10', what: 'a mic keeps speech that another mic heard much better', file: 'lib/crosstalk.ts', find: 'peak(near, mic) < rival - this.marginDb', put: 'peak(near, mic) < rival - 3 * this.marginDb', suites: ['unit', 'scenarios'] },
  { id: 'PLANT-11', what: 'a mic takes speech for its background noise', file: 'lib/crosstalk.ts', find: 'if (speech.some(Boolean)) this.floors', put: 'if (speech.every(Boolean)) this.floors', suites: ['unit', 'scenarios'] },
  { id: 'PLANT-12', what: 'a sentence that two mics heard is written twice', file: 'lib/session.ts', find: 'if (this.#asClear(mic, seg)) return true;', put: '', suites: ['unit', 'scenarios'] },
  { id: 'PLANT-13', what: 'the saved text names the wrong mic', file: 'lib/session.ts', find: '`Mic ${mic + 1}: `', put: '`Mic ${mic}: `', suites: ['unit', 'protocol'] },
  // ---------- the files ----------
  { id: 'PLANT-14', what: 'closing the app loses the sentence being spoken', file: 'lib/session.ts', find: 'this.flush(); // still transcribe', put: 'this.stopped = true; // still transcribe', suites: ['unit', 'protocol'] },
  { id: 'PLANT-15', what: 'after Clear the text goes on in the old file', file: 'lib/session.ts', find: '    this.textFile = null;\n    this.stamp = null;', put: '', suites: ['unit', 'protocol'] },
  { id: 'PLANT-16', what: 'Mic 2 is saved into Mic 1\'s recording', file: 'lib/session.ts', find: 'this.#audioWriter(mic).append(chunk)', put: 'this.#audioWriter(0).append(chunk)', suites: ['unit', 'protocol'] },
  { id: 'PLANT-17', what: 'a saved recording says that it is empty', file: 'lib/wav.ts', find: 'this.dataBytes += written - (written % 2); // whole 16-bit samples only\n      this.#writeHeader();', put: 'this.dataBytes += written - (written % 2);', suites: ['unit'] },
  { id: 'PLANT-18', what: 'a file that cannot be written says nothing', file: 'lib/session.ts', find: 'if (!this.textErrorSent) this.send({ type: \'error\', message: `Could not save transcript: ${err.message}` });', put: '', suites: ['unit', 'protocol'] },
  { id: 'PLANT-19', what: 'a profile cannot be changed without a new name', file: 'lib/profiles.ts', find: 'p.id !== id && nameKey(p.name) === key', put: 'nameKey(p.name) === key', suites: ['unit'] },
  { id: 'PLANT-20', what: 'a profile\'s limits are not checked', file: 'lib/tuning.ts', find: 'Math.min(max, Math.max(min, v))', put: 'v', suites: ['unit'] },
  // ---------- the server ----------
  { id: 'PLANT-21', what: 'any website open in the browser can use the app', file: 'server.ts', find: 'return new URL(origin).host === req.headers.host;', put: 'return Boolean(new URL(origin).host);', suites: ['protocol'] },
  { id: 'PLANT-22', what: 'the settings are forgotten when the app is closed', file: 'server.ts', find: 'JSON.stringify({ ...readSettings(), ...patch }, null, 2)', put: 'JSON.stringify(patch.id ?? {}, null, 2)', suites: ['protocol'] },
  { id: 'PLANT-23', what: 'the server ends before the last sentence is written', file: 'server.ts', find: 'const LAST_WORDS_MS = 30000;', put: 'const LAST_WORDS_MS = 1;', suites: ['protocol'] },
  { id: 'PLANT-24', what: 'a speech model that dies stays dead', file: 'lib/transcriber.ts', find: '    this.model = null;\n    this.select(model.id);', put: '', suites: ['unit', 'protocol'] },
  { id: 'PLANT-25', what: 'after a long break in the connection the oldest sound is kept, not the newest', file: 'web/backlog.ts', find: 'chunks.shift();', put: 'chunks.pop();', suites: ['unit', 'ui'] },
  // ---------- the page ----------
  { id: 'PLANT-26', what: 'Stop does not finish the sentence', file: 'web/app.ts', find: "  else send({ type: 'flush' });\n  keepAwake(", put: '  keepAwake(', suites: ['ui', 'robot'] },
  { id: 'PLANT-27', what: 'the Model menu gets an empty heading more each time (Denis, 9 November)', file: 'web/app.ts', find: '    els.model.replaceChildren();', put: '    els.model.length = 0;', suites: ['ui', 'robot'] },
  { id: 'PLANT-28', what: 'the downloaded text has no times', file: 'web/app.ts', find: '`[${fmtTime(l.start)}] ${lineText(l)}`', put: 'lineText(l)', suites: ['ui', 'robot'] },
  { id: 'PLANT-29', what: 'Clear empties the page, but the server goes on in the old file', file: 'web/app.ts', find: "  send({ type: 'reset' });", put: '', suites: ['ui', 'robot'] },
  { id: 'PLANT-30', what: 'words are read as HTML', file: 'web/app.ts', find: "(line.el.querySelector('.text') as HTMLElement).textContent = text;", put: "(line.el.querySelector('.text') as HTMLElement).innerHTML = text;", suites: ['ui', 'robot'] },
  { id: 'PLANT-31', what: 'a muted mic that was unplugged is heard when it is back', file: 'web/mics.ts', find: 'track.enabled = !slot.muted; // a disabled track plays digital silence', put: 'track.enabled = true;', suites: ['ui', 'robot'] },
  { id: 'PLANT-32', what: 'nobody is told that a mic was unplugged', file: 'web/mics.ts', find: '      drop(slot);\n      onChange();', put: '      drop(slot);', suites: ['ui', 'robot'] },
  { id: 'PLANT-33', what: 'the speaker\'s volume slider does nothing', file: 'web/speaker.ts', find: 'gain.gain.setTargetAtTime(value, ctx.currentTime, 0.02)', put: 'void value', suites: ['ui'] },
  { id: 'PLANT-34', what: 'the speaker unplugged: the sound goes on, on the laptop', file: 'web/app.ts', find: 'if (speaker && (!speakerConnected() || speaker.sinkId !== speakerId())) restartSpeaker();\n  else if', put: 'if', suites: ['ui'] },
  { id: 'PLANT-35', what: 'the projector\'s number of sentences does nothing', file: 'web/stage.ts', find: 'snap.finals.slice(-prefs.lines)', put: 'snap.finals.slice(-3)', suites: ['ui'] },
  { id: 'PLANT-36', what: 'the keyboard reaches buttons under the projector', file: 'web/stage.ts', find: 'el.inert = on;', put: 'el.inert = false;', suites: ['ui'] },
  { id: 'PLANT-37', what: 'the theme is forgotten', file: 'web/theme.ts', find: 'localStorage.setItem(KEY, ', put: 'sessionStorage.setItem(KEY, ', suites: ['ui'] },
  // ---------- how it looks, to eyes and to a screen reader ----------
  { id: 'PLANT-38', what: 'a button has no name for a screen reader', file: 'public/index.html', find: '<button data-action="smaller" aria-label="A−, smaller text" title="Smaller text (−)">A−</button>', put: '<button data-action="smaller"></button>', suites: ['a11y'] },
  { id: 'PLANT-39', what: 'the text above the transcript is 2 pixels lower', file: 'public/style.css', find: '.empty { max-width: 780px; margin: 0;', put: '.empty { max-width: 780px; margin: 2px 0 0;', suites: ['pictures'] },
  // ---------- the desktop app ----------
  { id: 'PLANT-40', what: 'the desktop app asks Google for a spelling dictionary', file: 'desktop/main.ts', find: '  session.defaultSession.setSpellCheckerLanguages([]);', put: '', suites: ['private'] },
];

/** The changes nobody chose: one operator, number, yes/no or call at a time, as a slip of the hand would. */
export interface Slip { file: string; line: number; at: number; end: number; put: string; was: string }

const SWAP: Record<string, string> = { '<': '<=', '<=': '<', '>': '>=', '>=': '>', '===': '!==', '!==': '===', '&&': '||', '||': '&&', '+': '-', '-': '+', '*': '/', '/': '*' };

/** Every place in a source file where such a slip can be. Not in what is only printed. */
export function slips(file: string, text: string): Slip[] {
  // Without its types, but with every character still in its place, so a slip's place is right in the source too.
  const code = stripTypeScriptTypes(text);
  const out: Slip[] = [];
  const add = (at: number, end: number, put: string) => out.push({ file, line: text.slice(0, at).split('\n').length, at, end, put, was: text.slice(at, end) });
  const words = (side: any) => side.type === 'TemplateLiteral' || (side.type === 'Literal' && typeof side.value === 'string');
  const visit = (node: any, parent: any): void => {
    const source = code.slice(node.start, node.end);
    if (node.type === 'ImportDeclaration' || (/^(Call|Expression)/.test(node.type) && source.startsWith('console.'))) return;
    if (node.type === 'IfStatement' && code.slice(node.test.start, node.test.end).includes('process.env.DEBUG')) return;
    if (node.type === 'BinaryExpression' || node.type === 'LogicalExpression') {
      const at = code.indexOf(node.operator, node.left.end); // only brackets and spaces can stand before it
      if (SWAP[node.operator] && !(node.operator === '+' && (words(node.left) || words(node.right)))) add(at, at + node.operator.length, SWAP[node.operator]);
    } else if (node.type === 'Literal' && typeof node.value === 'number' && parent.type !== 'Property') add(node.start, node.end, String(node.value + 1));
    else if (node.type === 'Literal' && typeof node.value === 'boolean') add(node.start, node.end, String(!node.value));
    else if (node.type === 'UnaryExpression' && node.operator === '!') add(node.start, node.end, text.slice(node.argument.start, node.argument.end));
    else if (node.type === 'ExpressionStatement' && node.expression.type === 'CallExpression') add(node.start, node.end, ';');
    for (const value of Object.values(node)) {
      for (const child of Array.isArray(value) ? value : [value]) if (typeof (child as Node | null)?.type === 'string') visit(child, node);
    }
  };
  visit(parse(code, { ecmaVersion: 'latest', sourceType: 'module' }), null);
  return out;
}

/** What the slips are looked for in: how the server decides, saves and answers. Not the converters and the benchmarks. */
const SLIP_FILES = ['server.ts', 'lib/calibrate.ts', 'lib/calibration-recording.ts', 'lib/crosstalk.ts', 'lib/model-pool.ts', 'lib/profiles.ts', 'lib/segmenter.ts', 'lib/session.ts', 'lib/steady.ts', 'lib/text.ts',
  'lib/transcriber.ts', 'lib/tuning.ts', 'lib/vad.ts', 'lib/voices.ts', 'lib/wav.ts', 'lib/wer.ts'];

/** Numbers from 0 to 1 that are the same for the same seed (mulberry32). */
function random(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** A copy of the app as it is on disk now, with the models and the packages of this one. */
function copyApp() {
  const dir = path.join(scratch('planted'), 'app');
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: ROOT, maxBuffer: 1 << 26 }).toString().trim().split('\n');
  for (const file of files) {
    if (!fs.statSync(path.join(ROOT, file), { throwIfNoEntry: false })?.isFile() || file.startsWith('docs/manual/img/')) continue;
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, file), path.join(dir, file));
  }
  for (const shared of ['node_modules', 'models']) fs.symlinkSync(fs.realpathSync(path.join(ROOT, shared)), path.join(dir, shared));
  return dir;
}

let running: ChildProcess | undefined;
/** Ends the suite that is running, with its servers and windows. */
function end() {
  try {
    if (running?.pid) process.kill(-running.pid, 'SIGKILL');
  } catch {
    // it has just ended by itself
  }
}

/** Runs one suite in the copy until something fails. What failed first, or null when all of it passed. */
function firstFailure(dir: string, name: string): Promise<string | null> {
  return new Promise((resolve) => {
    // A group of its own, so that the suite's servers and windows end with it.
    const child = spawn(process.execPath, ['test/run-all.ts', '--only', name], { cwd: dir, detached: true, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, TEST_RESULT: undefined } });
    running = child;
    let failed: string | null = null;
    let pending = '';
    child.stdout.on('data', (data) => {
      const lines = (pending + data).split('\n');
      pending = lines.pop() as string; // split() gives at least one piece
      const line = lines.find((l) => /^\s+✖ /.test(l));
      if (!line || failed) return;
      failed = line.trim().slice(2);
      end();
    });
    child.on('close', (code) => (running = undefined, resolve(failed ?? (code ? `${name} ended with exit code ${code}` : null))));
  });
}

if (import.meta.main) {
  const t = suite('planted');
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => (end(), process.exit(1)));
  const [part, parts] = (process.env.PLANTED_PART ?? '1/1').split('/').map(Number);
  const only = process.env.PLANTED_ONLY?.split(',');
  const mine = PLANTED.filter((bug, i) => (only ? only.includes(bug.id) : i % parts === part - 1));
  const dir = copyApp();
  const at = (file: string) => path.join(dir, file);
  /** The page as the browser gets it, after a change in web/. */
  const build = () => execFileSync(process.execPath, ['scripts/build-web.ts'], { cwd: dir, stdio: 'pipe' });
  const passes = new Map<string, string | null>(); // suite → what fails in it without any bug

  /** The app with `text` in `file`: what notices, or null. Each suite runs once without the bug first, when it is needed. */
  const noticed = async (file: string, text: string, suites: string[]) => {
    const before = fs.readFileSync(at(file), 'utf8');
    const put = (content: string) => {
      fs.writeFileSync(at(file), content);
      if (file.startsWith('web/')) build();
    };
    for (const name of suites) {
      if (!passes.has(name)) passes.set(name, await firstFailure(dir, name));
      if (passes.get(name)) continue; // it would "notice" everything
      put(text);
      const failure = await firstFailure(dir, name).finally(() => put(before));
      if (failure) return failure;
    }
    return null;
  };

  for (const { id, what, file, find, put, suites } of mine) {
    const text = fs.readFileSync(at(file), 'utf8');
    if (text.split(find).length !== 2) {
      t.check(id, `noticed: ${what}`, false, `its place in ${file} is gone or there twice: bring test/planted.ts up to date`);
      continue;
    }
    const failure = await noticed(file, text.replace(find, () => put), suites);
    t.check(id, `noticed: ${what}`, Boolean(failure), failure ? `by ${failure.slice(0, 160)}`
      : suites.some((name) => passes.get(name)) ? 'not known: a suite fails without it too (PLANT-00)' : `${suites.join(', ')} passed with it in ${file}`);
  }

  const count = Number(process.env.PLANTED_NEW ?? 0);
  if (count) {
    const seed = Number(process.env.PLANTED_SEED ?? Math.floor(Math.random() * 1e6)) + part - 1;
    const next = random(seed);
    const all = SLIP_FILES.flatMap((file) => slips(file, fs.readFileSync(at(file), 'utf8')));
    const missed: string[] = [];
    for (let i = 0; i < count; i++) {
      const slip = all.splice(Math.floor(next() * all.length), 1)[0];
      const text = fs.readFileSync(at(slip.file), 'utf8');
      const failure = await noticed(slip.file, text.slice(0, slip.at) + slip.put + text.slice(slip.end), ['unit', 'protocol']);
      const where = `${slip.file}:${slip.line} ${slip.was.replace(/\s+/g, ' ').slice(0, 60)} → ${slip.put === ';' ? 'left out' : slip.put.slice(0, 60)}`;
      console.log(`  ${failure ? 'noticed' : 'NOT noticed'}: ${where}${failure ? ` (${failure.slice(0, 80)})` : ''}`);
      if (!failure) missed.push(where);
    }
    // No limit: some slips change nothing anybody could see. The list is for whoever writes the next tests.
    t.check('PLANT-NEW', 'small slips at places nobody chose, in the server\'s code: how many the logic and server tests notice', true,
      `${count - missed.length} of ${count} noticed (PLANTED_SEED=${seed - part + 1})${missed.length ? `; not: ${missed.join('; ')}` : ''}`);
  }

  t.check('PLANT-00', 'without a planted bug, the suites that should notice them pass', ![...passes.values()].some(Boolean), [...passes].map(([name, failure]) => `${name}${failure ? `: ${failure.slice(0, 160)}` : ''}`).join(', '));
  fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  t.finish();
}
