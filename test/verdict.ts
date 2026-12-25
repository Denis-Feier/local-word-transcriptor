// One page out of many runs: is this commit safe, and why. GitHub tests it in nine jobs, each with a report of its own
// (run-all.ts writes run.json); this reads them all and says it in words a person who never saw a test id understands.
//
//   npm run verdict                                    every run of this commit in test-results/
//   node test/verdict.ts --github runs                 what a pull request needs (tests.yml): the runs in that folder
//
// Exit code 0 only for a yes. A part that did not finish is no yes: nobody knows.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { TestCase } from '../types/test.ts';

const ROOT = path.join(import.meta.dirname, '..'); // not from helpers.ts: this runs without npm ci
type System = 'Linux' | 'Windows' | 'Mac';
interface Run { id: string; commit: string; dirty: boolean; machine: { os: { platform: string } }; cases: (TestCase & { suite: string })[] }

const SYSTEMS: System[] = ['Linux', 'Windows', 'Mac'];
/** The suites of run-all.ts, as what they mean to a person. */
export const AREAS: [suites: string[], what: string][] = [
  [['static'], 'The code, the page and the test plan agree'],
  [['unit', 'protocol'], 'How the app decides, saves and answers'],
  [['smoke', 'scenarios'], 'Speech becomes the right text, under the right mic'],
  [['room'], 'Real use of the real app: people talking into virtual microphones'],
  [['ui'], 'Every button, menu and window'],
  [['pictures'], 'Every screen looks as approved, in the four themes'],
  [['a11y'], 'Usable with a screen reader and weak eyes'],
  [['robot', 'robot-new'], 'Nothing breaks under random clicking'],
  [['private'], 'Nothing leaves the computer'],
  [['installed'], 'The installer: installing, updating, opening'],
  [['engines', 'long', 'recordings'], 'The large models and a ten-minute meeting'],
  [['quality'], 'The text is as right, and comes as fast, as before'],
  [['planted'], 'The tests notice a bug put in on purpose'],
  [['stress'], 'Hours of meeting, and what happens at the limits'],
];
/** What tests.yml runs for a pull request: a part missing here did not finish. */
export const GITHUB: Record<System, string[]> = {
  Linux: ['static', 'unit', 'protocol', 'smoke', 'scenarios', 'ui', 'robot', 'pictures', 'a11y', 'private', 'room', 'quality'],
  Windows: ['private', 'room'],
  Mac: ['private', 'robot', 'a11y', 'room'],
};
/** run-all.ts names an engine's scenarios and a stress group after it: scenarios-canary-1b-v2, stress-soak. */
const suiteOf = (name: string) => (name.startsWith('scenarios-') ? 'engines' : name.startsWith('stress') ? 'stress' : name);
const systemOf = (run: Run): System => ({ darwin: 'Mac', win32: 'Windows' } as Record<string, System>)[run.machine.os.platform] ?? 'Linux';

/** The page, and whether it says yes. needed: the suites each system must have finished (none: whatever ran). */
export function verdict(runs: Run[], { needed = null, commit = runs[0]?.commit ?? '' }: { needed?: Record<System, string[]> | null; commit?: string } = {}) {
  const cases = new Map<string, TestCase[]>(); // "Mac room" -> its checks; the newest run of a suite counts
  for (const run of [...runs].sort((a, b) => a.id.localeCompare(b.id))) {
    const own = Map.groupBy(run.cases, (c) => `${systemOf(run)} ${suiteOf(c.suite)}`);
    for (const [key, list] of own) cases.set(key, list);
  }
  const of = (system: System, suites: string[]) => suites.flatMap((suite) => cases.get(`${system} ${suite}`) ?? []);
  const unfinished = needed ? SYSTEMS.flatMap((system) => needed[system].filter((suite) => !cases.has(`${system} ${suite}`)).map((suite) => ({ system, suite }))) : [];
  const areaOf = (suite: string) => AREAS.find(([suites]) => suites.includes(suite))?.[1] ?? suite;
  const all = [...cases.values()].flat();
  const failed = [...cases].flatMap(([key, list]) => {
    const [system, suite] = key.split(' ');
    return list.filter((c) => c.status === 'fail').map((c) => ({ ...c, system, area: areaOf(suite) }));
  });
  const passed = all.filter((c) => c.status === 'pass').length;
  const safe = !failed.length && !unfinished.length && passed > 0;
  const systems = SYSTEMS.filter((system) => [...cases.keys()].some((key) => key.startsWith(system)) || needed?.[system].length);
  const missing = [...Map.groupBy(unfinished, ({ suite }) => areaOf(suite))].map(([area, list]) => `${area} (${[...new Set(list.map((u) => u.system))].join(', ')})`);
  const why = failed.length ? `${failed.length} of ${passed + failed.length} checks failed.`
    : unfinished.length ? `Nothing failed, but ${missing.length === 1 ? 'one part' : `${missing.length} parts`} did not finish.`
      : passed ? `All ${passed} checks passed, on ${systems.join(', ').replace(/, ([^,]*)$/, ' and $1')}.` : 'No check ran.';
  const cell = (system: System, suites: string[]) => {
    const list = of(system, suites);
    const bad = list.filter((c) => c.status === 'fail').length;
    const gone = unfinished.some((u) => u.system === system && suites.includes(u.suite));
    return bad ? `✖ ${bad} of ${list.length} failed` : gone ? '? did not finish' : list.length ? `✔ ${list.filter((c) => c.status === 'pass').length}` : '';
  };
  const known = all.filter((c) => c.status === 'known').length;
  const lines = [
    `# Safe: ${safe ? 'yes' : failed.length ? 'no' : 'not known yet'}`,
    '',
    `${why} Commit \`${commit}\`.`,
    '',
    ...(failed.length ? ['## Why not', '', ...failed.map((c) => `- **${c.area}, ${c.system}** (${c.id}): ${c.title}.${c.detail ? ` What happened: ${String(c.detail).replace(/\s+/g, ' ').slice(0, 400)}` : ''}`), ''] : []),
    ...(missing.length ? ['## What did not finish', '', ...missing.map((m) => `- ${m}`), ''] : []),
    '## What was checked',
    '',
    `| | ${systems.join(' | ')} |`,
    `|---|${systems.map(() => '---|').join('')}`,
    ...AREAS.map(([suites, what]) => [what, ...systems.map((system) => cell(system, suites))]).filter(([, ...cells]) => cells.some(Boolean)).map((row) => `| ${row.join(' | ')} |`),
    '',
    ...(known ? [`${known === 1 ? 'One known limit is' : `${known} known limits are`} not counted as a failure (TESTING.md says which, and why).`, ''] : []),
    '## What this cannot say',
    '',
    ...[
      !of('Mac', ['engines']).length && 'How fast and how right the large models are: the full tier, on a Mac (`npm run test:full`).',
      !of('Mac', ['stress']).length && 'Whether it lasts for hours: the stress tier, on a Mac (`npm run test:stress`).',
      !SYSTEMS.some((system) => of(system, ['installed']).length) && 'Whether it installs and updates: GitHub\'s Desktop app workflow, whenever the app or its packages change.',
      'Whether a new person finds their way: a tester session before a release (`/tester`).',
      'Real Bluetooth headsets and a real room (TESTING.md §9).',
    ].filter(Boolean).map((l) => `- ${l}`),
  ];
  return { safe, page: `${lines.join('\n')}\n` };
}

if (import.meta.main) {
  const github = process.argv.indexOf('--github');
  const folder = path.resolve(github > 0 ? process.argv[github + 1] : path.join(ROOT, 'test-results'));
  const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT }).toString().trim();
  const files = fs.existsSync(folder) ? (fs.readdirSync(folder, { recursive: true }) as string[]).filter((f) => path.basename(f) === 'run.json') : [];
  const runs = files.map((f) => JSON.parse(fs.readFileSync(path.join(folder, f), 'utf8')) as Run).filter((run) => github > 0 || (run.commit === commit && !run.dirty));
  const { safe, page } = verdict(runs, { needed: github > 0 ? GITHUB : null, commit });
  console.log(page);
  process.exitCode = safe ? 0 : 1;
}
