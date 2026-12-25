// Makes the pictures of the last run of the `pictures` suite the approved ones: the changed and the new ones are copied
// to test/ui/approved/, those of screens that are gone are deleted. Look at them first (that run's
// pictures/index.html, or the before and after GitHub shows in the pull request that holds them).
//
//   npm run test:pictures && npm run pictures:approve        (on Linux: see pictures.ts)
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../helpers.ts';

const APPROVED = path.join(ROOT, 'test', 'ui', 'approved');
const RUNS = path.join(ROOT, 'test-results');
const last = (fs.existsSync(RUNS) ? fs.readdirSync(RUNS) : []).sort().reverse().map((run) => path.join(RUNS, run, 'pictures')).find((dir) => fs.existsSync(path.join(dir, 'pictures.json')));
if (!last) {
  console.error('No finished run of the pictures suite here: npm run test:pictures first.');
  process.exit(1);
}
const { system, changed, gone } = JSON.parse(fs.readFileSync(path.join(last, 'pictures.json'), 'utf8')) as { system: string; changed: string[]; gone: string[] };
if (system !== 'linux') {
  console.error(`The approved pictures are Linux's, and ${path.relative(ROOT, last)} was drawn on ${system}.`);
  process.exit(1);
}
fs.mkdirSync(APPROVED, { recursive: true });
for (const name of changed) fs.copyFileSync(path.join(last, `${name}.png`), path.join(APPROVED, `${name}.png`));
for (const file of gone) fs.rmSync(path.join(APPROVED, file));
console.log(`${path.relative(ROOT, last)}: ${changed.length} approved${changed.length ? ` (${changed.join(', ')})` : ''}, ${gone.length} deleted${gone.length ? ` (${gone.join(', ')})` : ''}.`);
