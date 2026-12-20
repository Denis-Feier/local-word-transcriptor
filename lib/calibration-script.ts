// The read-aloud script of a speaker's calibration (#78): about 3 minutes on the person's own mic. `npm run calibrate
// -- --script` prints it; lib/calibrate.ts finds its items in a recording (autoMarks) and scores them.
//
// Sources: the meeting sentences and short replies are from test/fixtures/meeting-ro.txt (the project's own); R-items
// marked FLEURS are sentences of the FLEURS Romanian test set (Google, CC-BY-4.0), picked for their names and numbers;
// the mixed and English sentences are the project's own.
import type { MarkKind, ScriptItem } from '../types/calibration.ts';

/** Part 1: the mic's noise. */
export const SILENCE_SEC = 10;
/** Part 4: natural pauses and sentence lengths. */
export const FREE_TALK_SEC = 60;
/**
 * The longest recording of the script taken (POST /calibrate/recording, #83): with its mixed part it lasts about 5
 * minutes. The reading screens get it with the script and stop before it.
 */
export const MAX_SECONDS = 8 * 60;
/**
 * The least a calibration is analysed on (#83's design): 15 of the 20 read sentences, and 30 s of free talk. The
 * reading screens ask for the missing sentences, and Finish waits for the 30 s; POST /calibrate checks both again.
 */
export const MIN_READ = 15;
export const MIN_TALK_SEC = 30;

const READ: [text: string, short?: boolean][] = [
  ['Bună ziua tuturor, să începem ședința de astăzi.'],
  ['Mai apoi, el a fost transferat la Spitalul Addenbrooke din Cambridge.'], // FLEURS 1953
  ['Vânzările au crescut cu doisprezece la sută față de anul trecut.'],
  ['Da.', true],
  ['Echipajele de pompieri au reușit să stingă incendiul în jurul orei 23:35.'], // FLEURS 1748
  ['Clientul din Timișoara ne-a cerut o ofertă nouă până vineri.'],
  ['După construirea barajului în 1963, au încetat inundațiile sezoniere care împrăștiau sedimente pe întreg cursul fluviului.'], // FLEURS 1721
  ['Cine se ocupă de raportul pentru consiliul de administrație?'],
  ['Pentru echipa Springboks, aceasta a pus capăt unei serii de cinci meciuri pierdute.'], // FLEURS 1978
  ['Exact.', true],
  ['Contractul de mentenanță expiră pe treizeci și unu decembrie.'],
  ['La nord, regiunea se învecinează cu Sahel, iar la sud și vest cu Oceanul Atlantic.'], // FLEURS 1897
  ['Am vorbit cu Andrei despre migrarea aplicației în cloud.'],
  ['Capitala Moldovei este Chișinău. Limba locală este româna, dar rusa este larg folosită.'], // FLEURS 1905
  ['Ședința următoare va avea loc joi la ora zece.'],
  ['De acord.', true],
  ['La doi ani de la sfârșitul războiului, foștii aliați erau acum dușmani și începea Războiul Rece.'], // FLEURS 1808
  ['Dacă nu primim piesele până la sfârșitul săptămânii, linia de producție din Pitești se va opri cel puțin trei zile, iar clientul va aplica penalități.'],
  ['După evenimentul de miercuri, Carpanedo a concurat în două curse individuale în cadrul Campionatelor.'], // FLEURS 1799
  ['Vă mulțumesc pentru răbdare și pentru toate ideile de astăzi.'],
];

/** Part 3, only for people who mix Romanian and English: Romanian with English words, then English. */
const MIXED = [
  'Am făcut deploy pe staging aseară.',
  'Trebuie să facem un code review înainte de merge.',
  'Build-ul a picat din cauza unui test flaky.',
  'Pune task-ul în backlog pentru sprintul următor.',
  'Avem un meeting cu clientul despre roadmap.',
  'Am dat push pe branch-ul de feature.',
  'Dashboard-ul arată un spike de erori în producție.',
  'Facem un call scurt după stand-up?',
  'Release-ul e planificat pentru vineri, după freeze.',
  'Am trimis feedback-ul pe pull request.',
];
const ENGLISH = [
  'The meeting will start at ten o\'clock tomorrow morning.',
  'Please send me the final version of the report.',
  'We need two more people on the support team.',
  'The new office is close to the train station.',
  'Thank you all for joining the call today.',
];

/** The whole script in recording order; `mixed` adds part 3 (mixed and English sentences). */
export function calibrationScript({ mixed = false }: { mixed?: boolean } = {}): ScriptItem[] {
  const item = (id: string, kind: MarkKind, text: string, lang: 'ro' | 'en' = 'ro', short = false): ScriptItem =>
    (short ? { id, kind, text, lang, short } : { id, kind, text, lang });
  return [
    item('S', 'silence', `Stay quiet for ${SILENCE_SEC} seconds.`),
    ...READ.map(([text, short], i) => item(`R${i + 1}`, 'read', text, 'ro', short)),
    ...(mixed ? [
      ...MIXED.map((text, i) => item(`M${i + 1}`, 'mixed', text)),
      ...ENGLISH.map((text, i) => item(`E${i + 1}`, 'english', text, 'en')),
    ] : []),
    item('F', 'free', `Talk freely for ${FREE_TALK_SEC} seconds: tell us about your last project.`),
  ];
}

/** The script as the person reads it, with how to record it so autoMarks() can find every item. */
export function printableScript({ mixed = false }: { mixed?: boolean } = {}): string {
  const items = calibrationScript({ mixed });
  const part = (kind: MarkKind) => items.filter((i) => i.kind === kind);
  return [
    'Speaker calibration: about 3 minutes, one person, on their own mic',
    '',
    'Record with the app: pick only this person\'s mic, tick Save audio, press Start. Read in a normal voice, as in a',
    'meeting. Wait about 3 seconds between two sentences. After a slip, carry on: do not read a sentence twice.',
    '',
    `1. Silence: stay quiet for ${SILENCE_SEC} seconds after pressing Start.`,
    '',
    `2. Read these ${part('read').length} sentences, one at a time:`,
    ...part('read').map((i) => `   ${i.id.padEnd(4)}${i.text}`),
    ...(mixed ? [
      '',
      `3. Read these ${part('mixed').length + part('english').length} sentences the way you would say them in a meeting:`,
      ...[...part('mixed'), ...part('english')].map((i) => `   ${i.id.padEnd(4)}${i.text}`),
    ] : []),
    '',
    `${mixed ? 4 : 3}. Wait about 5 seconds, then talk freely for ${FREE_TALK_SEC} seconds: tell us about your last project.`,
    '',
    'Press Stop. The recording is transcripts/<date-time>.wav (with two mics picked: -mic1.wav and -mic2.wav).',
    `Then: npm run calibrate -- transcripts/<date-time>.wav${mixed ? ' --mixed' : ''}`,
    '',
  ].join('\n');
}
