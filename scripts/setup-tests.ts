// Gets a computer ready to run the stress tier and the benchmark suite, and says (or runs) what to run, so several
// computers can measure the same thing and send their results back (TESTING.md §14.1, README: Benchmarking).
//
//   npm run setup:tests                         install what both need, check the computer, print the commands
//   npm run setup:tests -- --check              only check (installs nothing)
//   npm run setup:tests -- --stress             only what the stress tier needs (or --benchmark)
//   npm run setup:tests -- --models all         benchmark every model this computer can run (default: the four below)
//   npm run setup:tests -- --label my-pc        the benchmark's name for this computer (letters, digits, - and .)
//   npm run setup:tests -- --no-engines         skip the extra engines the stress tier switches between (STRESS-ENG)
//   npm run setup:tests -- --run                then run the benchmark (~1 h) and, once it has ended, the stress tier (~5 h)
//   npm run setup:tests -- --run --allow-battery     … on battery or in Low Power Mode too (speeds not comparable)
//   npm run benchmark-then-stress               the same as --run: set up this computer, the benchmark, then the stress tier
//                                               (any option above goes after --, e.g. npm run benchmark-then-stress -- --models all)
//
// Only Node's own modules are imported up front: the dependencies may not be installed yet (step 2 installs them).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] ?? null : null);
const checkOnly = args.includes('--check');
const wantStress = !args.includes('--benchmark') || args.includes('--stress');
const wantBench = !args.includes('--stress') || args.includes('--benchmark');
const allowBattery = args.includes('--allow-battery');
const label = option('--label')?.replace(/[^\w.-]+/g, '-').slice(0, 40) ?? null;
/** The benchmark's default: the two recommended models as the reference, and the two added in December 2026 (#85). */
const BENCH_DEFAULT = ['canary-1b-v2', 'parakeet-ultra', 'qwen3-asr-1.7b', 'qwen3-asr-0.6b'];
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const step = (text: string) => console.log(`\n▸ ${text}`);
// Windows runs npm.cmd only through its shell; Node itself goes without one, since the shell would split a path with a
// space in it (C:\Program Files\nodejs, the installer's default) at the space.
const sh = (cmd: string, list: string[]) => spawnSync(cmd, list, { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' && cmd === npm }).status ?? 1;
process.env.ENV_FILE ??= os.devNull; // like the tests, never the user's .env.local (TESTING.md §2 rule 9)

// 1. Node: it runs the .ts files itself from 22.18.
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 18)) {
  console.error(`✖ Node ${process.versions.node}: 22.18 or later is needed (it runs the .ts files itself). https://nodejs.org`);
  process.exit(1);
}
console.log(`Setting up ${os.platform()} ${os.arch()} for ${[wantStress && 'the stress tier', wantBench && 'the benchmark'].filter(Boolean).join(' and ')}${checkOnly ? ' (check only)' : ''}`);

// 2. The dependencies (Electron among them, for the stress tier's page groups). preflight.ts imports only Node's own
// modules up front, so it loads before them; installedAsLocked() compares the versions npm installed with the lockfile's.
const { installedAsLocked } = await import('../test/preflight.ts');
const stale = !installedAsLocked(ROOT);
if (stale && !checkOnly) {
  step('npm ci (the dependencies, as package-lock.json pins them)');
  if (sh(npm, ['ci', '--no-audit', '--no-fund'])) process.exit(1);
} else console.log(stale ? '! node_modules is missing or not what package-lock.json pins: npm ci' : '✔ dependencies installed as package-lock.json pins them');
if (!fs.existsSync(path.join(ROOT, 'node_modules'))) process.exit(1);

const { MODELS, isAvailable, isInstalled } = await import('../lib/models.ts');
const { config } = await import('../lib/config.ts');
const { STRESS_MODELS, STRESS_WANTED, STRESS_ENGINES, preflight, describe, runInTurn } = await import('../test/preflight.ts');
const runnable = (id: string) => {
  const m = MODELS.find((x) => x.id === id);
  return Boolean(m && !m.cloud && isAvailable(m, { whisperBin: config.whisper.bin }));
};

// 3. The models: what the stress tier needs, the engines it switches between where this computer can run them, and
// the benchmark's. Downloads go into models/ and stay (npm run setup lists them: npm run setup -- --list).
const benchModels = option('--models') === 'all' ? MODELS.filter((m) => !m.cloud && isAvailable(m, { whisperBin: config.whisper.bin })).map((m) => m.id)
  : option('--models')?.split(',').map((x) => x.trim()).filter(Boolean) ?? BENCH_DEFAULT;
const wanted = [...new Set([
  ...(wantStress ? [...STRESS_MODELS, ...STRESS_WANTED, ...(args.includes('--no-engines') ? [] : STRESS_ENGINES.filter((id) => id !== 'apple-dictation'))] : []),
  ...(wantBench ? benchModels : []),
])];
const skipped = wanted.filter((id) => !runnable(id));
const toGet = wanted.filter((id) => runnable(id) && !isInstalled(MODELS.find((m) => m.id === id) as (typeof MODELS)[number]));
if (skipped.length) console.log(`! not runnable here, skipped: ${skipped.join(', ')} (Whisper needs whisper-server, the NeMo models uv; npm run setup prints how)`);
if (checkOnly) {
  if (toGet.length) console.log(`! not downloaded yet: ${toGet.join(', ')} (npm run setup -- ${toGet.join(' ')})`);
} else {
  // setup.ts downloads the voice detector and the models not there yet, and lists every one.
  step(toGet.length ? `Downloading ${toGet.join(', ')} (npm run setup)` : 'The models (all downloaded already)');
  if (sh(process.execPath, ['scripts/setup.ts', ...wanted.filter(runnable)])) console.log('! a download failed: run npm run setup -- <id> again for it');
}

// 4. The benchmark's audio: the FLEURS Romanian test set (~500 MB, once). Off a Mac it voices the stress tier's
// meetings too, in place of macOS's Ioana voice (test/meeting.ts).
if (wantBench || (wantStress && process.platform !== 'darwin')) {
  const { ensureDataset } = await import('../lib/benchmark/dataset.ts');
  if (checkOnly) console.log(fs.existsSync(path.join(ROOT, 'benchmarks', 'data', 'fleurs-ro', 'test.tsv')) ? '✔ FLEURS Romanian downloaded' : '! FLEURS Romanian not downloaded yet');
  else {
    step('The FLEURS Romanian test set');
    await ensureDataset();
    console.log('✔ FLEURS Romanian');
  }
}

// 5. The computer itself: is it ready, and would its numbers be fair?
step('Checking this computer');
const stressFindings = wantStress ? await preflight({ stress: true, allowBattery, root: ROOT }) : [];
const benchFindings = wantBench ? await preflight({ stress: false, allowBattery, root: ROOT, models: benchModels.filter(runnable) }) : [];
const seen = new Set<string>();
const findings = [...stressFindings, ...benchFindings].filter((f) => !seen.has(f.name) && seen.add(f.name));
console.log(describe(findings));
const stressReady = wantStress && !stressFindings.some((f) => f.blocks);
const benchReady = wantBench && !benchFindings.some((f) => f.blocks);

// 6. What to run, and what to send back.
const benchArgs = ['--models', benchModels.filter(runnable).join(','), ...(label ? ['--label', label] : [])];
step('Next');
if (wantBench) console.log(`  ${benchReady ? '✔' : '✖'} benchmark (~1 h):  npm run benchmark:suite -- ${benchArgs.join(' ')}`
  + '\n      results: benchmarks/runs/<date>_<label>/ (report.md, run.json). Send the whole folder back; it holds no personal data.');
if (wantStress) console.log(`  ${stressReady ? '✔' : '✖'} stress tier (~5 h; a cool, idle computer on AC; nothing else running):  npm run test:stress${allowBattery ? ' -- --allow-battery' : ''}`
  + `\n      to try it first (~1 h):  npm run test:stress -- --short`
  + `\n      results: test-results/<date>_<commit>/ (report.md, run.json, stress/*.md). Send the whole folder back; the voices are synthetic or FLEURS readings (no --recordings), nothing personal.`);
if (wantBench && wantStress) console.log('  or both, one after the other (~6 h):  npm run benchmark-then-stress');
if (!args.includes('--run')) process.exit((wantStress && !stressReady) || (wantBench && !benchReady) ? 1 : 0);

// 7. --run (npm run benchmark-then-stress): the benchmark, then, once it has ended, the stress tier, each whether or
// not the one before passed (runInTurn). The stress tier checks the computer again as it starts (STRESS-PRE), and its
// speed-judged groups wait for a computer the benchmark warmed to cool down (up to 15 min).
const code = runInTurn([
  ...(wantBench ? [{ name: 'Benchmark suite (npm run benchmark:suite)', ready: benchReady, run: () => sh(process.execPath, ['scripts/benchmark-suite.ts', ...benchArgs]) }] : []),
  ...(wantStress ? [{ name: 'Stress tier (npm run test:stress)', ready: stressReady, run: () => sh(process.execPath, ['test/run-all.ts', 'stress', ...(allowBattery ? ['--allow-battery'] : [])]) }] : []),
]);
step('Done: send back the newest folders in benchmarks/runs/ and test-results/');
process.exit(code);
