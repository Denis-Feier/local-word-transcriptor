// Streaming live text (#109): the grey live line written by a streaming model while the final line stays the final
// model's (Canary), measured against today's live line (the final model's own guesses, with Steady live text). The
// same sentences as the benchmark suite's live-text stage (#27), on the same simulated clock (lib/benchmark/suite.ts).
//
//   npm run benchmark:live-stream -- --stream models/nemotron-labs-unified-asr-0.6b-Q8_0.gguf
//   npm run benchmark:live-stream -- --stream <gguf> --final canary-1b-v2 --live 40 --latency 0.32,0.56,1.12 --label mac-m5
//   --skip-today: only the streams (today's live line needs a final model fast enough for its guesses)
//
// --stream: a GGUF that transcribe.cpp streams (Nemotron unified 0.6B: handy-computer/nemotron-labs-unified-asr-0.6b-gguf
// on Hugging Face). --latency: look-ahead settings to try, from NVIDIA's table (LATENCIES). Results:
// benchmarks/runs/<date>_live-stream_<label>/run.json + report.md.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { config, ROOT } from '../lib/config.ts';
import { findModel, isInstalled } from '../lib/models.ts';
import { Transcriber } from '../lib/transcriber.ts';
import { TranscribeCppEngine } from '../lib/engines/transcribe-cpp.ts';
import { machineInfo, describeMachine } from '../lib/benchmark/machine.ts';
import { ensureDataset, loadClips, clipSamples, selectClips, audioSeconds, FLEURS_DIR } from '../lib/benchmark/dataset.ts';
import { beforeFinal, liveSentence, liveSentenceStreamed, onScreen, STAGES } from '../lib/benchmark/suite.ts';
import { corpusWer, sumSteadiness, median, wordDelays } from '../lib/benchmark/metrics.ts';
import type { BufferedStream } from '../lib/engines/transcribe-cpp.ts';
import type { LiveResult, Shown, StreamedResult } from '../lib/benchmark/suite.ts';
import type { Clip } from '../lib/benchmark/dataset.ts';

/** NVIDIA's buffered-streaming settings for Nemotron unified, by look-ahead latency (chunk + right). */
export const LATENCIES: Record<string, BufferedStream> = {
  '0.16': { leftMs: 5600, chunkMs: 80, rightMs: 80 },
  '0.32': { leftMs: 5600, chunkMs: 80, rightMs: 240 },
  '0.56': { leftMs: 5600, chunkMs: 160, rightMs: 400 },
  '1.12': { leftMs: 5600, chunkMs: 560, rightMs: 560 },
  '2.08': { leftMs: 5600, chunkMs: 1040, rightMs: 1040 },
};

type Opts = { stream: string; final: string; live: number; latencies: string[]; label: string; today: boolean };
type Memory = { rssMb: number; footprintMb: number | null; gpuFreeMb: number | null };
type Spoken = { text: string; end: number }[];
/** Seconds from a word's end to its first moment on screen, over every word of every sentence: median and 90th percentile. */
type Delay = { median: number | null; p90: number | null; words: number };
/** One way of writing the live line, over all the sentences. */
type Mode = {
  id: string; label: string; sentences: number; audioSec: number; firstWords: { raw: number | null; steady: number | null };
  /** Streams only: first words for a model that takes no time (the audio alone). */
  firstAudio: { raw: number | null; steady: number | null } | null;
  /** How long after it was said each word was first on screen (wordDelays): raw, steady, and steady for the audio alone. */
  delay: { raw: Delay; steady: Delay; steadyAudio: Delay | null };
  raw: ReturnType<typeof sumSteadiness>; steady: ReturnType<typeof sumSteadiness>;
  replaced: { raw: number; steady: number; sentences: number }; finalMs: number | null; finalWer: number;
  liveWer: number | null; modelShare: number; cpuShare: number; maxStepMs: number | null; updatesPerSentence: number;
  perSentence: (LiveResult | StreamedResult)[];
};

function parseArgs(argv: string[]): Opts {
  const option = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const stream = option('--stream');
  if (!stream) throw new Error('--stream <file.gguf> is needed: a model transcribe.cpp streams (Nemotron unified 0.6B)');
  const latencies = (option('--latency') ?? '0.32,0.56,1.12').split(',').map((s) => s.trim());
  const unknown = latencies.filter((l) => !LATENCIES[l]);
  if (unknown.length) throw new Error(`--latency: unknown ${unknown.join(', ')}; known: ${Object.keys(LATENCIES).join(', ')}`);
  return {
    stream: path.resolve(stream),
    final: option('--final') ?? 'canary-1b-v2',
    live: Math.max(3, Math.floor(Number(option('--live') ?? STAGES.live.full)) || STAGES.live.full),
    latencies,
    label: (option('--label') ?? os.platform()).replace(/[^\w.-]+/g, '-').slice(0, 40),
    today: !argv.includes('--skip-today'),
  };
}

/** This process's memory; on a Mac also its footprint (what Activity Monitor shows), and the GPU memory left. */
async function memory(): Promise<Memory> {
  let footprintMb: number | null = null;
  if (process.platform === 'darwin') {
    const out = spawnSync('footprint', [String(process.pid)], { encoding: 'utf8', timeout: 15000 }).stdout ?? '';
    const m = out.match(/Footprint:\s*([\d.]+)\s*(KB|MB|GB)/i);
    if (m) footprintMb = Math.round(Number(m[1]) * ({ KB: 1 / 1024, MB: 1, GB: 1024 }[m[2].toUpperCase()] ?? 1));
  }
  let gpuFreeMb: number | null = null;
  try {
    const { getAvailableBackendsAsync } = await import('transcribe-cpp');
    const gpu = (await getAvailableBackendsAsync()).find((d) => d.deviceType !== 'cpu' && d.memoryFree > 0);
    if (gpu) gpuFreeMb = Math.round(gpu.memoryFree / 1024 ** 2);
  } catch {
    // no GPU, or a build that does not say
  }
  return { rssMb: Math.round(process.memoryUsage().rss / 1024 ** 2), footprintMb, gpuFreeMb };
}

const quantile = (values: number[], q: number) => {
  const v = [...values].sort((a, b) => a - b);
  return v.length ? v[Math.min(v.length - 1, Math.floor(q * v.length))] : null;
};
const delayOf = (values: number[]): Delay => ({ median: median(values), p90: quantile(values, 0.9), words: values.length });

/** The live texts of a sentence with when each was on screen; for a stream with audioAlone, when its audio was there. */
const shownOf = (r: LiveResult | StreamedResult, audioAlone = false): Shown[] => ('updates' in r
  ? (audioAlone ? r.updates.map((u) => ({ shownAt: u.at, text: u.text })) : beforeFinal(r.updates, r.seconds + r.final.ms / 1000))
  : r.guesses.map((g) => ({ shownAt: g.at + g.ms / 1000, text: g.text })));

/** Sums one mode's sentences. spoken: each sentence's words with their end times; cpuSec: the process's CPU time over them. */
function summarize(id: string, label: string, results: (LiveResult | StreamedResult)[], clips: Clip[], spoken: Spoken[], cpuSec: number): Mode {
  const delays = (pick: 'raw' | 'steady', audioAlone = false) => results.flatMap((r, i) => {
    const finalAt = r.seconds + r.final.wait + r.final.ms / 1000;
    return wordDelays(onScreen(shownOf(r, audioAlone))[pick], r.final.text, finalAt, spoken[i]);
  });
  const audioSec = results.reduce((n, r) => n + r.seconds, 0);
  const finalWords = results.reduce((n, r) => n + r.steady.finalWords, 0);
  const ref = (i: number) => clips[i].ref; // results are in the order of clips
  const streamed = results.flatMap((r, i) => ('updates' in r ? [{ ref: ref(i), hyp: r.streamText, maxFeedMs: r.maxFeedMs }] : []));
  const modelMs = results.reduce((n, r) => n + r.final.ms + ('updates' in r ? r.computeMs : r.guesses.reduce((m, g) => m + g.ms, 0)), 0);
  return {
    id,
    label,
    sentences: results.length,
    audioSec,
    firstWords: { raw: median(results.map((r) => r.firstLive.raw)), steady: median(results.map((r) => r.firstLive.steady)) },
    firstAudio: results.every((r) => 'firstAudio' in r)
      ? { raw: median(results.map((r) => (r as StreamedResult).firstAudio.raw)), steady: median(results.map((r) => (r as StreamedResult).firstAudio.steady)) }
      : null,
    delay: { raw: delayOf(delays('raw')), steady: delayOf(delays('steady')), steadyAudio: results.every((r) => 'updates' in r) ? delayOf(delays('steady', true)) : null },
    raw: sumSteadiness(results.map((r) => r.raw)),
    steady: sumSteadiness(results.map((r) => r.steady)),
    replaced: {
      raw: finalWords ? results.reduce((n, r) => n + r.replaced.raw, 0) / finalWords : 0,
      steady: finalWords ? results.reduce((n, r) => n + r.replaced.steady, 0) / finalWords : 0,
      sentences: results.filter((r) => r.replaced.steady > 0).length,
    },
    finalMs: median(results.map((r) => r.final.ms + 1000 * r.final.wait)),
    finalWer: corpusWer(results.map((r, i) => ({ ref: ref(i), hyp: r.final.text })), { diacritics: false }).wer,
    liveWer: streamed.length ? corpusWer(streamed, { diacritics: false }).wer : null,
    modelShare: audioSec ? modelMs / 1000 / audioSec : 0,
    cpuShare: audioSec ? cpuSec / audioSec : 0,
    maxStepMs: streamed.length ? Math.max(...streamed.map((r) => r.maxFeedMs)) : null,
    updatesPerSentence: results.reduce((n, r) => n + ('updates' in r ? r.updates.length : r.guesses.length), 0) / Math.max(1, results.length),
    perSentence: results,
  };
}

const sec = (x: number | null) => (x == null ? '—' : `${x.toFixed(1)} s`);
const f2 = (x: number | null) => (x == null ? '—' : x.toFixed(2));
const pct = (x: number | null, d = 0) => (x == null ? '—' : `${(100 * x).toFixed(d)} %`);

function report(run: any): string {
  const modes: Mode[] = run.modes;
  const base = modes[0]; // every mode has the same sentences
  const lines = [
    `# Streaming live text (#109): ${run.name}`,
    '',
    `Measured on ${run.startedAt.slice(0, 10)} with Live Transcriber ${run.machine.app.version} (${run.machine.app.commit ?? '?'}${run.machine.app.dirty ? ', uncommitted changes' : ''}), transcribe-cpp ${run.machine.runtimes['transcribe-cpp']}.`,
    '',
    `**Computer:** ${describeMachine(run.machine)}; Node ${run.machine.node}.`,
    '',
    `**Sentences:** the suite's live-text stage, ${base.sentences} FLEURS Romanian sentences (${(base.audioSec / 60).toFixed(1)} min), each replayed on a simulated clock as the page sends it (100 ms at a time). The final line is always ${run.final.label}'s; only the grey live line changes.`,
    '',
    `**Streaming model:** ${path.basename(run.stream.file)} on ${run.stream.device}, buffered streaming (5.6 s of context, a chunk, a look-ahead), told it hears Romanian.`,
    '',
    '## The live line',
    '',
    '*First words*: median time from the start of the sentence to the first word on screen. *Erasure*: words shown and then taken back, the final replacing the live line included, per word of the final (0 = never). *Coverage*: words of the final already on screen when it arrived. *Replaced by the final*: words on screen that the final did not keep, per word of the final, and in how many sentences. *Raw*: the text as the model wrote it; *steady*: with Steady live text (the default), which also keeps a word back until it is whole.',
    '',
    '| Live line | First words raw | First words steady | First words steady, audio alone | Erasure raw | Erasure steady | Coverage raw | Coverage steady | Replaced by the final (steady) | Updates / sentence |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...modes.map((m) => `| ${m.label} | ${sec(m.firstWords.raw)} | ${sec(m.firstWords.steady)} | ${sec(m.firstAudio?.steady ?? null)} | ${f2(m.raw.normalizedErasure)} | ${f2(m.steady.normalizedErasure)} | ${pct(m.raw.coverage)} | ${pct(m.steady.coverage)} | ${pct(m.replaced.steady, 1)} of words, ${m.replaced.sentences}/${m.sentences} sentences | ${m.updatesPerSentence.toFixed(1)} |`),
    '',
    '*Audio alone*: when the audio that brought the first words was there, as if the streaming model took no time: the least its first words can take on any computer.',
    '',
    '## Word by word',
    '',
    `*Delay per word*: how long after a word was said (its end, from ${path.basename(run.stream.file)}'s word times of the whole sentence) it was first on screen, over every word of every sentence; a word first shown by the final counts from the final's arrival.`,
    '',
    '| Live line | Delay per word raw, median | Delay per word steady, median | steady, 90 % of words within | steady, audio alone | Words timed |',
    '|---|---|---|---|---|---|',
    ...modes.map((m) => `| ${m.label} | ${sec(m.delay.raw.median)} | ${sec(m.delay.steady.median)} | ${sec(m.delay.steady.p90)} | ${sec(m.delay.steadyAudio?.median ?? null)} | ${m.delay.steady.words} |`),
    '',
    '## The final line and the cost',
    '',
    `*Final after the pause*: median time from the end of the sentence to the final line (a live guess still running delays it; with a streaming live line the final model makes no guesses, but it shares the GPU with the stream's last step). *Live text WER*: the streaming model's own text of each sentence, once its look-ahead is flushed (diacritics ignored), against the final's. *Model time*: both models' time per second of audio. *CPU*: this process's CPU time per second of audio, both models together.`,
    '',
    '| Live line | Final after the pause | Final WER | Live text WER | Model time per s of audio | Longest stream step | CPU per s of audio |',
    '|---|---|---|---|---|---|---|',
    ...modes.map((m) => `| ${m.label} | ${m.finalMs == null ? '—' : `${Math.round(m.finalMs)} ms`} | ${m.finalWer.toFixed(2)} % | ${m.liveWer == null ? '—' : `${m.liveWer.toFixed(2)} %`} | ${Math.round(1000 * m.modelShare)} ms | ${m.maxStepMs == null ? '—' : `${m.maxStepMs} ms`} | ${Math.round(1000 * m.cpuShare)} ms |`),
    '',
    '## Memory',
    '',
    '| | Process RSS | Footprint (macOS) | GPU memory free |',
    '|---|---|---|---|',
    ...Object.entries(run.memory as Record<string, Memory>).map(([k, m]) => `| ${k} | ${m.rssMb} MB | ${m.footprintMb == null ? '—' : `${m.footprintMb} MB`} | ${m.gpuFreeMb == null ? '—' : `${m.gpuFreeMb} MB`} |`),
    '',
    '## How it was measured',
    '',
    '- Today\'s live line: the suite\'s live-text stage as it is (`liveSentence`): a guess of the whole sentence so far at 0.6 s, then every 0.5 s or twice the model\'s own time, while the model is free; Steady live text on top.',
    '- Streaming: `liveSentenceStreamed`: each 100 ms of the sentence is fed once it exists and the streaming model is free; a new text is on screen when its feed returns. No guesses from the final model.',
    '- A sentence\'s clock starts with its audio (FLEURS clips start with a little silence, as the app\'s sentences start with a pre-roll), so first-word times include it for every row alike.',
    '- `run.json` next to this report has every sentence: the guesses or stream updates with their times, the final, the stream\'s own text.',
  ];
  return `${lines.join('\n')}\n`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const finalModel = findModel(opts.final);
  if (!finalModel || !isInstalled(finalModel)) throw new Error(`${opts.final} is not installed (npm run setup -- ${opts.final})`);
  if (!fs.existsSync(opts.stream)) throw new Error(`${opts.stream} not found`);
  await ensureDataset(FLEURS_DIR);
  const clips = selectClips(selectClips(loadClips(FLEURS_DIR), STAGES.accuracy.full), opts.live);
  const load = (c: Clip) => clipSamples(c, FLEURS_DIR);
  const startedAt = new Date().toISOString();
  const name = `${startedAt.slice(0, 16).replace('T', '_').replace(':', '-')}_live-stream_${opts.label}`;
  const out = path.join(ROOT, 'benchmarks', 'runs', name);
  const mem: Record<string, Memory> = { 'Before any model': await memory() };

  // 1. The final model, warmed up like the suite does.
  const transcriber = new Transcriber(config);
  await transcriber.select(finalModel.id);
  if (transcriber.state !== 'ready') throw new Error(transcriber.message);
  for (const c of selectClips(clips, 3)) await transcriber.transcribe(load(c), { prompt: '' });
  mem[`${finalModel.label} loaded`] = await memory();
  console.log(`${finalModel.label}: ${transcriber.status().device}; ${clips.length} sentences, ${(audioSeconds(clips) / 60).toFixed(1)} min`);

  // 2. The streaming model next to it, and when each word of each sentence ends by its word times.
  const engine = new TranscribeCppEngine({ modelPath: opts.stream, language: config.language });
  const t0 = Date.now();
  await engine.load();
  if (!engine.canStream) throw new Error(`${path.basename(opts.stream)} loaded, but transcribe.cpp cannot stream it`);
  const loadSec = (Date.now() - t0) / 1000;
  mem['Both models loaded'] = await memory();
  console.log(`${path.basename(opts.stream)}: ${engine.device} in ${loadSec.toFixed(1)} s, language hint ${engine.hint ?? 'none'}`);
  const spoken: Spoken[] = [];
  for (const c of clips) spoken.push(await engine.wordEnds(load(c)));

  // 3. Today: the final model's guesses, with Steady live text (--skip-today: where the final model is too slow for
  // the guesses to mean anything, such as Canary on a small CPU).
  const modes: Mode[] = [];
  const cpuSec = (since: NodeJS.CpuUsage) => {
    const d = process.cpuUsage(since);
    return (d.user + d.system) / 1e6;
  };
  let cpu = process.cpuUsage();
  if (opts.today) {
    const today: LiveResult[] = [];
    for (const c of clips) today.push(await liveSentence(transcriber, load(c), { partialEverySec: config.partialEverySec }));
    modes.push(summarize('today', `${finalModel.label} guesses (today)`, today, clips, spoken, cpuSec(cpu)));
    console.log(`  today: first words ${sec(modes[0].firstWords.steady)} steady, delay per word ${sec(modes[0].delay.steady.median)}, erasure ${f2(modes[0].steady.normalizedErasure)}`);
  }

  // 4. The streamed live line at each look-ahead.
  for (const latency of opts.latencies) {
    const geometry = LATENCIES[latency];
    await liveSentenceStreamed(() => engine.openStream(geometry), transcriber, load(clips[0])); // warm-up
    cpu = process.cpuUsage();
    const results: StreamedResult[] = [];
    for (const c of clips) results.push(await liveSentenceStreamed(() => engine.openStream(geometry), transcriber, load(c)));
    const mode = summarize(`stream-${latency}`, `Streaming, ${latency} s look-ahead`, results, clips, spoken, cpuSec(cpu));
    modes.push(mode);
    console.log(`  ${latency} s: first words ${sec(mode.firstWords.steady)} steady, delay per word ${sec(mode.delay.steady.median)}, erasure ${f2(mode.steady.normalizedErasure)}, live WER ${mode.liveWer?.toFixed(1)} %`);
  }
  mem['After the runs'] = await memory();
  const finalDevice = transcriber.status().device;
  await engine.unload();
  await transcriber.shutdown();

  const run = {
    schema: 1, name, startedAt, finishedAt: new Date().toISOString(), machine: await machineInfo(),
    final: { id: finalModel.id, label: finalModel.label, device: finalDevice },
    stream: { file: opts.stream, device: engine.device, fallback: engine.fallback, loadSec, language: engine.hint ?? null, latencies: Object.fromEntries(opts.latencies.map((l) => [l, LATENCIES[l]])) },
    clips: clips.map((c) => c.file), spoken, memory: mem, modes,
  };
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'run.json'), JSON.stringify(run, null, 1));
  fs.writeFileSync(path.join(out, 'report.md'), report(run));
  console.log(`\nResults: ${path.relative(ROOT, out)}/  (report.md, run.json)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(ROOT, 'scripts', 'live-stream-bench.ts')) {
  main().catch((err) => {
    console.error(`✖ ${err.message}`);
    process.exit(1);
  });
}
