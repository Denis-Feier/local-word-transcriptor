// Is the text still as right, and does it come as fast, as in the version that was approved last? (TESTING.md §7.11)
//
//   npm run test:quality                      this version against the approved one (test/quality.json), ~15 min, alone
//   node test/quality.ts --against v1.1.0     against another version: a commit, a tag or a branch
//   npm run quality:approve                   from now on, measure against this commit (after committing the change)
//
// Both versions hear the same open recordings (FLEURS, read Romanian sentences with checked texts), through the whole
// server: the microphones' sound cut into sentences, given to the right mic, and written by the model. They take turns
// on the same computer, so a slow or a hot computer slows both down. Only the difference counts, never a stored number.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { clipSamples, datasetReady, ensureDataset, FLEURS_DIR, loadClips, selectClips, type Clip } from '../lib/benchmark/dataset.ts';
import { editDistance, words } from '../lib/wer.ts';
import { ROOT, SR, scratch, silence, sleep, startServer, suite, twoMics } from './helpers.ts';

/** How many sentences: read one after the other into one mic; by two people on two mics; and at the speed of speech, for the delay. */
const SENTENCES = { one: 60, two: 40, delay: 6 };
const ROUNDS = 2; // of the speed: a version is as fast as in its better round
const SPEED = 10; // times faster than speech, where only the text counts

/** What is still as good, in the same words as the page and the tests' report. */
export interface Quality { one: number; two: number; model: number; delay: number }
/** One sentence as the server wrote it, and when it came. */
interface Written { mic: number; start: number; end: number; ms: number; text: string; at: number }

/** Where the new version is worse than the approved one, in words; none: as good. Wrong words in points (%), times in ms. */
export function worse(now: Quality, before: Quality): string[] {
  const out: string[] = [];
  const points = (what: string, a: number, b: number) => a - b > 0.3 && out.push(`${what}: ${b.toFixed(1)} % of the words wrong before, ${a.toFixed(1)} % now`);
  points('one mic', now.one, before.one);
  points('two people on two mics', now.two, before.two);
  if (now.model > before.model * 1.25 + 2) out.push(`the model takes ${now.model.toFixed(0)} ms for a second of speech, before ${before.model.toFixed(0)} ms`);
  if (now.delay > before.delay * 1.25 + 100) out.push(`a sentence comes ${(now.delay / 1000).toFixed(1)} s after its last word, before ${(before.delay / 1000).toFixed(1)} s`);
  return out;
}

const median = (list: number[]) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];

const APPROVED = path.join(ROOT, 'test', 'quality.json');

if (import.meta.main) {
  if (process.argv.includes('--approve')) {
    const approved = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT }).toString().trim();
    fs.writeFileSync(APPROVED, `${JSON.stringify({ approved })}\n`);
    console.log(`from now on, measured against ${approved}`);
  } else await main();
}

/** The few recordings it needs. The whole set is 500 MB: where nobody has it, only these are kept (GitHub keeps them between runs). */
async function recordings(count: number): Promise<{ clip: Clip; samples: Float32Array }[]> {
  const kept = path.join(ROOT, 'benchmarks', 'data', 'quality');
  if (!datasetReady() && !datasetReady(kept)) {
    const whole = scratch('fleurs');
    await ensureDataset(whole);
    const chosen = selectClips(loadClips(whole), count);
    fs.mkdirSync(path.join(kept, 'test'), { recursive: true });
    for (const { file } of chosen) fs.copyFileSync(path.join(whole, 'test', file), path.join(kept, 'test', file));
    const wanted = new Set(chosen.map((c) => c.file));
    const table = fs.readFileSync(path.join(whole, 'test.tsv'), 'utf8').split('\n').filter((line) => wanted.has(line.split('\t')[1]));
    fs.writeFileSync(path.join(kept, 'test.tsv'), `${table.join('\n')}\n`);
    fs.rmSync(whole, { recursive: true, force: true });
  }
  const dir = datasetReady() ? FLEURS_DIR : kept;
  return selectClips(loadClips(dir), count).map((clip) => ({ clip, samples: clipSamples(clip, dir) }));
}

/** The app as it was at a commit, beside this one, with the packages it had then. */
function checkout(commit: string) {
  const dir = path.join(scratch('approved'), 'app');
  try {
    execFileSync('git', ['cat-file', '-e', `${commit}^{commit}`], { cwd: ROOT, stdio: 'pipe' });
  } catch {
    execFileSync('git', ['fetch', '--depth', '1', 'origin', commit], { cwd: ROOT, stdio: 'pipe' }); // GitHub's copy has the newest commit only
  }
  execFileSync('git', ['worktree', 'add', '--detach', dir, commit], { cwd: ROOT, stdio: 'pipe' });
  const lock = (root: string) => fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8');
  if (lock(dir) === lock(ROOT)) fs.symlinkSync(fs.realpathSync(path.join(ROOT, 'node_modules')), path.join(dir, 'node_modules'));
  else execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['ci', '--no-audit', '--no-fund'], { cwd: dir, stdio: 'pipe', shell: process.platform === 'win32', env: { ...process.env, ELECTRON_SKIP_BINARY_DOWNLOAD: '1' } }); // only its server runs
  return { dir, remove: () => execFileSync('git', ['worktree', 'remove', '--force', dir], { cwd: ROOT, stdio: 'pipe' }) };
}

/** Speaks into a version's mics, `speed` times as fast as speech, and gives every sentence it wrote. */
async function speak(port: number, mics: Float32Array[], speed: number): Promise<Written[]> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?mics`);
  await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
  const written: Written[] = [];
  const open = new Set<number>();
  let from = 0;
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    if (msg.type === 'vad' && msg.speaking) open.add(msg.id);
    if (msg.type !== 'final') return;
    open.delete(msg.id);
    if (msg.text) written.push({ mic: msg.mic, start: msg.start, end: msg.end, ms: msg.ms, text: msg.text, at: ((performance.now() - from) / 1000) * speed });
  });
  const CHUNK = SR / 10;
  const chunks = Math.ceil(mics[0].length / CHUNK);
  from = performance.now();
  for (let i = 0; i < chunks; i++) {
    const frame = new Float32Array(1 + mics.length * CHUNK);
    new Uint32Array(frame.buffer, 0, 1)[0] = mics.length;
    mics.forEach((samples, mic) => frame.set(samples.subarray(i * CHUNK, (i + 1) * CHUNK), 1 + mic * CHUNK));
    ws.send(frame.buffer);
    const wait = from + ((i + 1) * 100) / speed - performance.now();
    if (wait > 0) await sleep(wait);
  }
  ws.send(JSON.stringify({ type: 'flush' }));
  for (let calm = 0; calm < 20; await sleep(100)) calm = open.size ? 0 : calm + 1;
  ws.close();
  return written.sort((a, b) => a.start - b.start);
}

async function main() {
  const t = suite('quality');
  const QUAL = {
    one: 'one person on one mic: no more words wrong than in the approved version',
    two: 'two people on two mics, in turn and over each other: no more words wrong, lost or under the wrong mic than in the approved version',
    speed: 'the model is no slower and a sentence comes no later than in the approved version, both measured in turn on this computer',
  };
  const at = process.argv.indexOf('--against');
  const approved = at > 0 ? process.argv[at + 1] : (JSON.parse(fs.readFileSync(APPROVED, 'utf8')) as { approved: string }).approved;
  const its = approved.slice(0, 7); // a commit's short name; a tag's is short enough
  const sentences = await recordings(SENTENCES.one);
  /** One after the other, with the pauses people make. */
  const inTurn = (list: typeof sentences, pause = 1.2) => list.flatMap(({ samples }) => [silence(pause), samples]).concat(silence(1.5));
  const join = (parts: Float32Array[]) => {
    const out = new Float32Array(parts.reduce((sum, p) => sum + p.length, 0));
    parts.reduce((offset, p) => (out.set(p, offset), offset + p.length), 0);
    return out;
  };
  const alone = join(inTurn(sentences));
  // Two people in turn; every fourth sentence begins 1.5 s before the other person has finished.
  const people: Float32Array[] = [new Float32Array(alone.length), new Float32Array(alone.length)];
  let clock = 1;
  let ends = 0;
  sentences.slice(0, SENTENCES.two).forEach(({ samples }, i) => {
    const start = i % 4 === 3 ? clock - 1.9 : clock;
    people[i % 2].set(samples, Math.round(start * SR));
    ends = start + samples.length / SR;
    clock = ends + 0.4 + (i % 3) * 0.5;
  });
  const [mic1, mic2] = twoMics(...(people.map((p) => p.subarray(0, Math.round((ends + 1.5) * SR))) as [Float32Array, Float32Array]), { bleedDb: 10, lagMs: 60, gain2Db: 3 });
  const live = join(inTurn(sentences.slice(0, SENTENCES.delay)));

  const old = checkout(approved);
  const versions = { now: ROOT, before: old.dir };
  const found: Record<keyof typeof versions, Quality> = { now: { one: 0, two: 0, model: Infinity, delay: Infinity }, before: { one: 0, two: 0, model: Infinity, delay: Infinity } };
  const wrong = (spoken: string[], text: string[]) => {
    const count = spoken.reduce((sum, s, mic) => sum + editDistance(words(s), words(text[mic])), 0);
    return (100 * count) / spoken.reduce((sum, s) => sum + words(s).length, 0);
  };
  try {
    for (let round = 0; round < ROUNDS; round++) {
      for (const name of round % 2 ? (['now', 'before'] as const) : (['before', 'now'] as const)) {
        const server = await startServer({ root: versions[name], env: { MODELS_DIR: process.env.MODELS_DIR ?? path.join(ROOT, 'models'), DEBUG: undefined } });
        try {
          const quality = found[name];
          const one = await speak(server.port, [alone], SPEED);
          quality.model = Math.min(quality.model, median(one.map((w) => w.ms / (w.end - w.start))));
          const said = await speak(server.port, [live], 1);
          quality.delay = Math.min(quality.delay, median(said.map((w) => (w.at - w.end) * 1000)));
          if (!round) {
            quality.one = wrong([sentences.map((s) => s.clip.ref).join(' ')], [one.map((w) => w.text).join(' ')]);
            const two = await speak(server.port, [mic1, mic2], SPEED);
            const of = (mic: number) => sentences.slice(0, SENTENCES.two).filter((_, i) => i % 2 === mic).map((s) => s.clip.ref).join(' ');
            quality.two = wrong([of(0), of(1)], [0, 1].map((mic) => two.filter((w) => w.mic === mic).map((w) => w.text).join(' ')));
          }
          console.log(`  ${name === 'now' ? 'this version' : its}, round ${round + 1}: ${quality.one.toFixed(2)} % wrong on one mic, ${quality.two.toFixed(2)} % on two; ${quality.model.toFixed(0)} ms for a second of speech; ${(quality.delay / 1000).toFixed(2)} s after the last word`);
        } finally {
          await server.stop();
        }
      }
    }
  } finally {
    old.remove();
  }
  const { now, before } = found;
  const bad = worse(now, before);
  const is = (...what: string[]) => !bad.some((line) => what.some((w) => line.startsWith(w)));
  t.check('QUAL-01', QUAL.one, is('one mic'), `${now.one.toFixed(1)} %, ${its}: ${before.one.toFixed(1)} %`);
  t.check('QUAL-02', QUAL.two, is('two people'), `${now.two.toFixed(1)} %, ${its}: ${before.two.toFixed(1)} %`);
  t.check('QUAL-03', QUAL.speed, is('the model', 'a sentence'),
    `${now.model.toFixed(0)} ms for a second of speech, ${(now.delay / 1000).toFixed(2)} s after the last word; ${its}: ${before.model.toFixed(0)} ms, ${(before.delay / 1000).toFixed(2)} s`);
  t.finish();
}
