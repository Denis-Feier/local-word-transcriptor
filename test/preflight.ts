// Is this computer ready for a stress run or a benchmark, and would its numbers be fair? Shared by the stress tier's
// first check (STRESS-PRE, test/run-all.ts) and the setup script for other computers (scripts/setup-tests.ts), whose
// runs (the benchmark, then the stress tier) go one after another through runInTurn().
// Each finding is { name, ok, detail, blocks }: `blocks` stops a stress run (TESTING.md §14.1); the rest are warnings.
// The app's lib/ is imported only inside preflight(), once the dependencies are installed (the setup script's step 2).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type Finding = { name: string; ok: boolean; detail: string; blocks: boolean };
type ModelLike = { id: string; size: string; file?: string; dir?: string; cloud?: boolean };

/** The models a stress run needs: the tier's model for most groups, Canary for the soak, the overload and capacity. */
export const STRESS_MODELS = ['parakeet-ro-110m', 'canary-1b-v2'];
/** Required to keep up in STRESS-CAP-01 (the recommended models): missing, the check cannot judge them. */
export const STRESS_WANTED = ['parakeet-ultra'];
/** Used when installed: the engines STRESS-ENG-01/03 kill and switch between. */
export const STRESS_ENGINES = ['whisper-large-v3-turbo', 'jackrabbit-110m-ro', 'parakeet-redux', 'qwen3-asr-0.6b', 'apple-dictation'];

const tryRun = (cmd: string, args: string[]) => {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 });
  } catch {
    return null;
  }
};

/** Bytes from a catalogue size such as "1.1 GB" or "850 MB"; null for "kept by macOS" and the like. */
export function sizeBytes(size: string): number | null {
  const m = String(size).match(/([\d.]+)\s*(KB|MB|GB)/i);
  return m ? Number(m[1]) * { KB: 1e3, MB: 1e6, GB: 1e9 }[m[2].toUpperCase() as 'KB' | 'MB' | 'GB'] : null;
}

const sizeOf = (p: string): number => {
  const st = fs.statSync(p, { throwIfNoEntry: false });
  if (!st) return 0;
  if (!st.isDirectory()) return st.size;
  return fs.readdirSync(p).reduce((sum, name) => sum + sizeOf(path.join(p, name)), 0);
};

/**
 * Whether a model's file or folder is whole: at least 85 % of its catalogue size for one file, 50 % for a folder (the
 * catalogue rounds, and a folder's size can include a part that is optional). On 2026-11-30 something deleted every
 * model file over ~129 MB and left the small ones: the folders still looked installed (TESTING.md §12, 2026-12-17).
 */
export function modelWhole(model: ModelLike, where: string): { ok: boolean, detail: string } {
  const want = sizeBytes(model.size);
  const have = sizeOf(where);
  if (!have) return { ok: false, detail: `${model.id}: not downloaded (${path.basename(where)})` };
  if (want === null) return { ok: true, detail: `${model.id}: ${(have / 1e6).toFixed(0)} MB` };
  const share = have / want;
  const ok = share >= (model.file ? 0.85 : 0.5);
  return { ok, detail: `${model.id}: ${(have / 1e6).toFixed(0)} MB of ${model.size}${ok ? '' : ' (incomplete: delete ' + where + ' and run npm run setup -- ' + model.id + ')'}` };
}

/** Another test run going on: it would slow this one (and the 2026-12-18 benchmark waited for one). */
async function otherRuns(): Promise<string[]> {
  const { processRows } = await import('./system.ts');
  let rows: { pid: number, ppid: number, cmd: string }[] = [];
  try {
    rows = processRows();
  } catch {
    return [];
  }
  // This run's own family is not another run: what started it (`caffeinate -dimsu node test/run-all.ts …` leaves a
  // helper that names the run, between it and caffeinate; npm's `sh -c`) and what it started.
  const parent = new Map(rows.map((r) => [r.pid, r.ppid]));
  const below = new Set([process.pid]); // this process and what it started
  for (let grew = true; grew;) {
    grew = false;
    for (const [pid, ppid] of parent) if (below.has(ppid) && !below.has(pid)) below.add(pid), (grew = true);
  }
  const above = new Set<number>(); // what started it, up to the first process
  for (let pid = parent.get(process.pid); pid && !above.has(pid) && !below.has(pid); pid = parent.get(pid)) above.add(pid);
  return rows.filter((r) => /test[\\/]run-all\.ts|scripts[\\/]benchmark(-suite)?\.ts/.test(r.cmd) && !below.has(r.pid) && !above.has(r.pid))
    .map((r) => `${r.pid} ${r.cmd}`);
}

/** The readings the stress tier takes of its servers, tried on this process: a system that cannot give them fails every group. */
async function readings(): Promise<{ ok: boolean, detail: string }> {
  const { OPEN_FILES, openFiles, processRows } = await import('./system.ts');
  const { processMemory } = await import('./helpers.ts');
  try {
    const mem = await processMemory(process.pid);
    const files = await openFiles(process.pid);
    const listed = processRows().some((r) => r.pid === process.pid);
    const ok = mem.mb > 0 && files > 0 && listed;
    return { ok, detail: `this process: ${mem.mb} MB${mem.footprint ? ' (footprint)' : process.platform === 'win32' ? ' (private bytes)' : ' (resident)'}, ${files} ${OPEN_FILES}, ${listed ? 'in' : 'missing from'} the process list` };
  } catch (err) {
    return { ok: false, detail: `cannot read processes here: ${(err as Error).message.split('\n')[0]}` };
  }
}

/**
 * The checks. `stress`: for the stress tier (macOS, Windows or Linux, its tools, its models, Electron, disk); otherwise
 * for a benchmark. `allowBattery`: run on battery or in Low Power Mode anyway (the report says so).
 */
export async function preflight({ stress = true, allowBattery = false, root = process.cwd(), models = [] as string[] } = {}): Promise<Finding[]> {
  const out: Finding[] = [];
  const add = (name: string, ok: boolean, detail: string, blocks = true) => out.push({ name, ok, detail, blocks: blocks && !ok });

  // Node runs the .ts files itself from 22.18 (type stripping on by default).
  const [major, minor] = process.versions.node.split('.').map(Number);
  add('Node', major > 22 || (major === 22 && minor >= 18), `Node ${process.versions.node} (22.18 or later needed: it runs the .ts files itself)`);

  const platform = process.platform;
  if (stress) {
    if (platform === 'win32') add('System', false, `Windows ${os.release()}: readings through PowerShell (memory is private bytes, open files are handles), no thermal readings, STRESS-DISK-01 and -02 skipped`, false);
    else if (platform === 'darwin') add('System', true, `macOS ${os.release()}`);
    else add('System', false, 'Linux: memory is the resident size (no physical footprint), no thermal readings, STRESS-DISK-01 skipped (needs hdiutil)', false);
    for (const tool of platform === 'win32' ? ['powershell.exe'] : ['ps', 'lsof']) {
      const where = tryRun(platform === 'win32' ? 'where' : 'which', [tool])?.trim().split(/\r?\n/)[0];
      add(`Tool: ${tool}`, Boolean(where), where || `${tool} not found`);
    }
    const read = await readings();
    add('Readings', read.ok, read.detail);
    const fleurs = fs.existsSync(path.join(root, 'benchmarks', 'data', 'fleurs-ro', 'test.tsv'));
    if (platform === 'darwin') {
      const ioana = /^Ioana\s/m.test(tryRun('say', ['-v', '?']) ?? '');
      add('Voice', ioana, ioana ? 'say -v Ioana (the meetings\' voices)' : `no Ioana voice: the meetings use ${fleurs ? 'FLEURS readings' : 'the fixture\'s 3 sentences'}. Add it in System Settings › Accessibility › Spoken Content › System voice › Manage Voices (Romanian, Ioana)`, false);
    } else add('Voice', fleurs, fleurs ? 'FLEURS Romanian readings (real voices; a Mac uses its Ioana voice, so the two are not compared line for line)' : 'no FLEURS set yet: the meetings would use the fixture\'s 3 sentences, weak evidence for accuracy and attribution. npm run setup:tests downloads it', false);
    let electron = '';
    try {
      electron = (await import('electron')).default as unknown as string;
    } catch {}
    add('Electron', Boolean(electron) && fs.existsSync(electron), electron ? `Electron at ${path.relative(root, electron)}` : 'Electron not installed: npm ci');
  }

  if (platform === 'win32') {
    const { windowsPower } = await import('./system.ts');
    const { onAc, saver } = await windowsPower();
    add('Power', onAc !== false || allowBattery, onAc === null ? 'not readable' : onAc ? 'on mains power' : `on battery${allowBattery ? ' (allowed by --allow-battery: speeds not comparable)' : ': plug the computer in, or pass --allow-battery (speeds not comparable)'}`);
    add('Power plan', !saver || allowBattery, saver === null ? 'not readable' : saver ? `Power saver: it holds the CPU back${allowBattery ? ' (allowed by --allow-battery)' : '; pick Balanced or High performance, or pass --allow-battery'}` : 'not Power saver');
  }
  if (platform === 'darwin') {
    const batt = tryRun('pmset', ['-g', 'batt']) ?? '';
    const onAc = /'AC Power'/.test(batt);
    const low = /lowpowermode\s+1/.test(tryRun('pmset', ['-g']) ?? '');
    add('Power', onAc || allowBattery, onAc ? 'on AC power' : `on battery${allowBattery ? ' (allowed by --allow-battery: speeds not comparable)' : ': plug the Mac in, or pass --allow-battery (speeds not comparable)'}`);
    add('Low Power Mode', !low || allowBattery, low ? `on: it holds the CPU and GPU back${allowBattery ? ' (allowed by --allow-battery)' : '; turn it off in System Settings › Battery, or pass --allow-battery'}` : 'off');
    const level = (tryRun('notifyutil', ['-g', 'com.apple.system.thermalpressurelevel']) ?? '').match(/(\d+)\s*$/)?.[1];
    add('Heat', !level || Number(level) === 0, level ? `macOS thermal pressure level ${level} (0 is nominal; the speed-judged groups wait up to 15 min for it)` : 'not readable', false);
  }

  const free = fs.statfsSync(root);
  const freeGb = (free.bavail * free.bsize) / 1e9;
  const needGb = stress ? 3 : 1;
  add('Disk', freeGb >= needGb, `${freeGb.toFixed(1)} GB free (${needGb} GB needed${stress ? ': WAVs of up to 4 h per mic' : ''})`);

  const others = await otherRuns();
  add('Other runs', others.length === 0, others.length ? `another test or benchmark is running: ${others.map((l) => l.slice(0, 80)).join('; ')}` : 'none');

  // The models: the stress tier's own, then whatever the caller names (a benchmark's).
  const { MODELS, modelPath, SILERO_VAD } = await import('../lib/models.ts');
  const { MODELS_DIR } = await import('../lib/config.ts');
  add('Voice detector', fs.existsSync(path.join(MODELS_DIR, SILERO_VAD.file)), SILERO_VAD.file);
  const check = (id: string, blocks: boolean) => {
    const m = MODELS.find((x) => x.id === id);
    if (!m || m.cloud) return add(`Model ${id}`, false, `${id}: not in the catalogue (npm run setup -- --list)`, blocks);
    const w = modelWhole(m, modelPath(m));
    add(`Model ${id}`, w.ok, w.detail, blocks);
  };
  if (stress) {
    for (const id of STRESS_MODELS) check(id, true);
    for (const id of STRESS_WANTED) check(id, false);
  }
  for (const id of models.filter((x) => !(stress && STRESS_MODELS.includes(x)))) check(id, true);
  return out;
}

type LockedPackage = { version?: string; optional?: boolean };
const lockedPackages = (file: string): Record<string, LockedPackage> | null => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')).packages ?? null;
  } catch {
    return null;
  }
};

/**
 * node_modules is as package-lock.json pins it: every package npm would install is there at its locked version, by npm's
 * own record of what it installed (node_modules/.package-lock.json). The files' times say nothing: git rewrites
 * package-lock.json on a checkout or merge that changes it, and on this project's Mac it was newer than the install
 * whose versions it pins, so the setup script ran `npm ci` (all of node_modules again, Electron included) for nothing.
 * Optional packages are left out: npm skips the ones for other systems.
 */
export function installedAsLocked(root: string): boolean {
  const locked = lockedPackages(path.join(root, 'package-lock.json'));
  const installed = lockedPackages(path.join(root, 'node_modules', '.package-lock.json'));
  if (!locked || !installed) return false;
  return Object.entries(locked).every(([where, p]) => !where || p.optional || installed[where]?.version === p.version);
}

/** A run the setup script starts (scripts/setup-tests.ts --run): its heading, whether the checks found it ready, and the run itself, giving an exit code. */
export type RunStep = { name: string; ready: boolean; run: () => number };

/**
 * The setup script's runs, one after another in the order given (the benchmark, then the stress tier): each starts when
 * the one before has ended, also when that one failed or was not ready, so one long run's failure never costs the
 * other. A run the checks found not ready is left out and counts as a failure. Returns the first failure's exit
 * code, else 0.
 */
export function runInTurn(steps: RunStep[], say: (line: string) => void = console.log): number {
  let code = 0;
  for (const step of steps) {
    if (!step.ready) {
      say(`\n✖ ${step.name}: not ready (the checks above say why), left out`);
      code ||= 1;
      continue;
    }
    say(`\n▸ ${step.name}`);
    const result = step.run();
    if (result) say(`! ${step.name} ended with exit code ${result}; going on`);
    code ||= result;
  }
  return code;
}

/** One line per finding, ✔ / ✖ (stops the run) / ! (a warning). */
export const describe = (findings: Finding[]) => findings.map((f) => `  ${f.ok ? '✔' : f.blocks ? '✖' : '!'} ${f.name}: ${f.detail}`).join('\n');
