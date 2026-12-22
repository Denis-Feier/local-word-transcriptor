/**
 * Does the server keep memory after an in-process model is let go, and does it keep more with every switch (#102)?
 * Drives the real Transcriber in this process, the way the server does: the base model, then each model under test
 * loaded and unloaded `--cycles` times with the base model between, a few sentences transcribed on each. After every
 * unload it reads this process's memory three times: as it is, after a full garbage collection (the native memory of a
 * sherpa-onnx recognizer is freed only when V8 collects its handle), and, after the last cycle of each model, after the
 * allocator was asked to give its free pages back (malloc_zone_pressure_relief on macOS, malloc_trim on Linux).
 *
 *   node --expose-gc test/switch-memory.ts [--base parakeet-ro-110m] [--models parakeet-redux,qwen3-asr-0.6b]
 *        [--cycles 4] [--sentences 6] [--vmmap dir] [--json]
 *
 * Reads the models folder only; writes nothing but the --vmmap files (macOS: `vmmap -summary` at the key points).
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import { ROOT, config } from '../lib/config.ts';
import { Transcriber } from '../lib/transcriber.ts';
import { decodeWav } from '../lib/wav.ts';
import { processRows } from './system.ts';

const run = promisify(execFile);
const require = createRequire(import.meta.url);
const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? (process.argv[i + 1] as string) : fallback;
};
const BASE = arg('base', 'parakeet-ro-110m');
const MODELS = arg('models', 'parakeet-redux,qwen3-asr-0.6b').split(',').filter(Boolean);
const CYCLES = Number(arg('cycles', '4'));
const SENTENCES = Number(arg('sentences', '6'));
const VMMAP = arg('vmmap', '');
const JSON_OUT = process.argv.includes('--json'); // a last line `switch-memory-json {...}` for STRESS-ENG-04
const MB = 1024 * 1024;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const gc = (globalThis as { gc?: () => void }).gc;
if (!gc) throw new Error('run with node --expose-gc');

/** The allocator's "give free pages back to the system", or null where there is none. */
function reliefFn(): (() => number) | null {
  try {
    const koffi = require('koffi');
    if (process.platform === 'darwin') {
      const lib = koffi.load('/usr/lib/libSystem.B.dylib');
      const relief = lib.func('size_t malloc_zone_pressure_relief(void *zone, size_t goal)');
      return () => Number(relief(null, 0)) / MB;
    }
    if (process.platform === 'linux') {
      const lib = koffi.load('libc.so.6');
      const trim = lib.func('int malloc_trim(size_t pad)');
      return () => trim(0);
    }
  } catch (err: any) {
    console.log(`(no allocator relief: ${err.message})`);
  }
  return null;
}
// Looked up on first use: transcribe-cpp sets Koffi's configuration when it is first imported, which Koffi refuses
// once any library is loaded, so libSystem/libc is loaded only after the base model is up.
let reliefCache: (() => number) | null | undefined;
const relief = () => (reliefCache === undefined ? (reliefCache = reliefFn()) : reliefCache);

/** Sentences to transcribe: FLEURS readings when the benchmark data is here, else the test fixture. */
function sentences(): Float32Array[] {
  const dir = path.join(ROOT, 'benchmarks', 'data', 'fleurs-ro', 'test');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.wav')).sort().slice(0, SENTENCES).map((f) => path.join(dir, f)) : [];
  if (!files.length) files.push(...Array(SENTENCES).fill(path.join(ROOT, 'test', 'fixtures', 'ro.wav')));
  return files.map((f) => decodeWav(fs.readFileSync(f)).samples);
}
const audio = sentences();

/** This process's footprint as top shows it (macOS), or null elsewhere. */
async function footprint(): Promise<number | null> {
  if (process.platform !== 'darwin') return null;
  try {
    const { stdout } = await run('top', ['-l', '1', '-pid', String(process.pid), '-stats', 'pid,mem'], { timeout: 10000 });
    const line = stdout.trim().split('\n').reverse().find((l) => l.trim().startsWith(String(process.pid)));
    const m = line?.trim().split(/\s+/)[1]?.match(/^([\d.]+)([BKMG])/);
    if (!m) return null;
    return Math.round(Number(m[1]) * ({ B: 1 / MB, K: 1 / 1024, M: 1, G: 1024 } as Record<string, number>)[m[2] as string]!);
  } catch {
    return null;
  }
}

type Row = { step: string; rss: number; footprint: number | null; heap: number; external: number; children: number; models: number };
const rows: Row[] = [];
async function measure(step: string): Promise<Row> {
  const { rss, heapTotal, external } = process.memoryUsage();
  // A model in a process of its own (lib/engines/child.ts, #102): its resident memory, and how many there are.
  const kids = processRows().filter((r) => r.ppid === process.pid && !/\b(ps|top|vmmap)\b/.test(r.cmd));
  const row = { step, rss: Math.round(rss / MB), footprint: await footprint(), heap: Math.round(heapTotal / MB), external: Math.round(external / MB), children: Math.round(kids.reduce((sum, r) => sum + r.rss, 0) / 1024), models: kids.length };
  rows.push(row);
  console.log(`${step.padEnd(44)} rss ${String(row.rss).padStart(5)} MB  footprint ${String(row.footprint ?? '-').padStart(5)} MB  heap ${row.heap} MB  external ${row.external} MB  model processes ${row.models} (${row.children} MB)`);
  return row;
}

async function vmmap(name: string) {
  if (!VMMAP || process.platform !== 'darwin') return;
  try {
    fs.mkdirSync(VMMAP, { recursive: true });
    const { stdout } = await run('vmmap', ['-summary', String(process.pid)], { timeout: 60000, maxBuffer: 64 * MB });
    fs.writeFileSync(path.join(VMMAP, `${String(rows.length).padStart(2, '0')}-${name}.txt`), stdout);
  } catch (err: any) {
    console.log(`(vmmap failed: ${err.message})`);
  }
}

const transcriber = new Transcriber(config);
async function use(id: string) {
  const t0 = Date.now();
  await transcriber.select(id);
  if (transcriber.state !== 'ready') throw new Error(`${id}: ${transcriber.message}`);
  const load = Date.now() - t0;
  let words = 0;
  for (const samples of audio) words += (await transcriber.transcribe(samples)).text.split(/\s+/).filter(Boolean).length;
  console.log(`  ${id}: loaded in ${(load / 1000).toFixed(1)} s on ${transcriber.engine?.device ?? '?'}, ${audio.length} sentences, ${words} words`);
}

/** After an unload: as it is, after a full GC, and (last cycle) after the allocator gave its free pages back. */
async function afterUnload(label: string, last: boolean) {
  await sleep(5000);
  await measure(`${label}: as it is`);
  gc!();
  await sleep(2000);
  gc!();
  await sleep(1000);
  await measure(`${label}: after GC`);
  const give = last ? relief() : null;
  if (give) {
    const freed = give();
    await sleep(1000);
    await measure(`${label}: after relief (${typeof freed === 'number' ? freed.toFixed(0) : freed})`);
  }
  if (last) await vmmap(label.replace(/\W+/g, '-'));
}

console.log(`switch-memory: ${process.platform} ${process.arch}, node ${process.version}, pid ${process.pid}; base ${BASE}; models ${MODELS.join(', ')}; ${CYCLES} cycles; ${audio.length} sentences each`);
await use(BASE);
await sleep(5000);
gc();
await sleep(2000);
await measure(`start on ${BASE} (after GC)`);
await vmmap('start');
for (const id of MODELS) {
  for (let c = 1; c <= CYCLES; c++) {
    await use(id);
    await measure(`on ${id} #${c}`);
    if (c === 1) await vmmap(`on-${id}`);
    await use(BASE);
    await afterUnload(`back after ${id} #${c}`, c === CYCLES);
  }
}
await transcriber.shutdown();
await sleep(1000);
await measure('shut down');

const start = rows[0] as Row;
console.log('\nsummary (MB above the start, after GC, on the base model):');
for (const r of rows.filter((x) => x.step.includes('after GC') || x.step.includes('relief'))) {
  console.log(`  ${r.step.padEnd(44)} rss ${r.rss - start.rss >= 0 ? '+' : ''}${r.rss - start.rss}  footprint ${r.footprint === null || start.footprint === null ? '-' : `${r.footprint - start.footprint >= 0 ? '+' : ''}${r.footprint - start.footprint}`}  model processes ${r.models} (${r.children} MB)`);
}
if (JSON_OUT) console.log(`switch-memory-json ${JSON.stringify({ platform: process.platform, base: BASE, models: MODELS, cycles: CYCLES, rows })}`);
process.exit(0);
