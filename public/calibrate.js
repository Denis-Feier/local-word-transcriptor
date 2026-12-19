// A speaker's calibration, the reading screens (#83, phase 2a): the page at /?calibrate. Before you start (the name, the
// mic and a live check of it), 10 s of quiet, the script's sentences one at a time, then a minute of free talk. The page
// finds each sentence by the mic's level while it is read, so its marks are exact; at the end it sends the recording and
// the marks to the server (POST /calibrate/recording), which saves them for `npm run calibrate`. Nothing goes over the
// WebSocket, so no meeting session starts. Every string in Romanian (the default) and English; the design's boards
// (issue #83) show each screen in the four themes.
import { initTheme } from './theme.js';
import { listInputs, openCapture } from './mics.js';
const clock = (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
/** Romanian puts "de" between a number from 20 on and its noun: 10 secunde, 20 de propoziții. */
const de = (n) => (n % 100 >= 20 || (n >= 100 && n % 100 === 0) ? 'de ' : '');
const EN = {
    pageTitle: 'Calibration',
    view: 'Calibration',
    calibrating: 'Calibrating',
    stepsLabel: 'Parts of the calibration',
    stQuiet: 'Quiet',
    stRead: 'Sentences',
    stMixed: 'Mixed',
    stTalk: 'Free talk',
    stSave: 'Save',
    progressLabel: 'Calibration progress',
    pause: 'Pause',
    keySpace: 'Space',
    privacy: 'Recorded on this computer only: saved in the app\u2019s calibration folder and sent nowhere.',
    cancel: 'Cancel',
    continue: 'Continue',
    tryAgain: 'Try again',
    introCount: (mixed) => `Calibration \u00b7 about ${mixed ? 4 : 3} minutes`,
    introTitle: 'Calibrate a speaker',
    introLead: (quiet, n) => `About 3 minutes on the person\u2019s own mic: ${quiet} seconds of quiet, ${n} short sentences read aloud, then a minute of free talk. The recording shows how loud this person speaks and how long their pauses are, to find the speech settings that suit them.`,
    fName: 'Name',
    fNameHint: 'The person calibrated: part of the file\u2019s name.',
    fMic: 'Microphone',
    fMicHint: 'The one this person speaks into in meetings.',
    micDefault: 'System default',
    micSay: 'Say \u201cbună ziua\u201d: the bar should move.',
    micOk: 'Heard clearly on this mic.',
    mcQuiet: 'Very quiet on this mic. Move it closer, about a hand\u2019s width from the mouth, or check that it isn\u2019t muted.',
    mcNone: 'No sound from this mic. It may be muted, or a second Bluetooth headset: a Mac takes sound from only one.',
    fMixed: 'Mixes English words into Romanian: add 15 such sentences (about a minute more)',
    fLang: 'Instructions in',
    tipsLabel: 'Before you start',
    tip1: 'Sit as in a meeting, with the mic where it will be.',
    tip2: 'Read in your normal voice. A slip is fine: press Read again.',
    tip3: 'Everyone else in the room stays quiet for these 3 minutes.',
    tipSr: 'Using a screen reader? Wear headphones, so its voice isn\u2019t recorded with the sentences.',
    startCal: 'Start calibration',
    quietCount: (n) => `Quiet \u00b7 ${n} seconds`,
    quietTitle: 'Please stay quiet',
    quietHint: (n) => `Measuring the room\u2019s background noise. Everyone, please stay quiet for ${n} seconds.`,
    quietNext: (n) => `Then: ${n} sentences, one at a time.`,
    stateQuiet: 'Quiet',
    spokeTitle: 'Someone spoke during the quiet part',
    spokeText: 'Starting the 10 seconds again. Everyone, please stay quiet.',
    noisyTitle: 'It\u2019s too noisy for a good calibration',
    noisyText: 'The quiet part was noisy twice. Close the door, switch off fans or a projector near the mic, and ask the others to stay silent or wait outside.',
    quietAgain: 'Try the quiet part again',
    anyway: 'Continue anyway',
    anywayNote: 'The result may be less exact.',
    count: (n, total, again) => `Sentence ${n} of ${total}${again ? ' \u00b7 second try' : ''}`,
    countMixed: (n, total, again) => `Mixed \u00b7 ${n} of ${total}${again ? ' \u00b7 second try' : ''}`,
    readHint: 'Read it aloud, as you would in a meeting.',
    shortHint: 'A short reply: say it the way you would answer someone.',
    mixedHint: 'Read it the way you would say it in a meeting.',
    againHint: 'Read it again from the start, when you\u2019re ready. The first try is left out.',
    tagMixed: 'Romanian with English words',
    tagEnglish: 'English',
    stateListen: 'Listening\u2026',
    stateHear: 'Hearing you',
    stateDone: 'Got it \u00b7 next one in a moment',
    readAgain: 'Read again',
    skip: 'Skip',
    next: 'Next',
    noneTitle: 'I didn\u2019t hear this one',
    noneText: 'Read it aloud, or press Skip to leave it out. Check that the mic isn\u2019t muted.',
    longTitle: (n) => `Sentence ${n} took much longer than its words need`,
    longText: 'If someone else spoke, or it was read twice, read it again. Otherwise carry on.',
    itWasFine: 'It was fine',
    shortTitle: 'Not enough to calibrate yet',
    shortText: (n, need) => `Only ${n === 1 ? '1 sentence was' : `${n} sentences were`} read (${need} needed).`,
    readMissed: (n) => (n === 1 ? 'Read the missing one' : `Read the missing ${n}`),
    startOver: 'Start over',
    stopCal: 'Stop calibrating',
    pausedTitle: (w) => (w.part === 'read' ? `Paused at ${w.mixed ? 'mixed sentence' : 'sentence'} ${w.n} of ${w.total}`
        : w.part === 'quiet' ? 'Paused in the quiet part' : 'Paused in the free talk'),
    pausedText: 'Nothing is recorded while paused. Continue when the room is quiet again.',
    pausedRestart: 'Nothing is recorded while paused. This part starts again from its beginning when you continue.',
    lostTitle: 'The mic stopped sending sound',
    lostText: (w) => `It may be unplugged, switched off or out of battery. The recording is paused ${w.part === 'read' ? `at ${w.mixed ? 'mixed sentence' : 'sentence'} ${w.n}` : w.part === 'quiet' ? 'in the quiet part' : 'in the free talk'}. Connect the mic, then press Continue.`,
    lostStill: 'The mic still sends no sound. Check it, then press Continue again.',
    talkCount: (t, total) => `Free talk \u00b7 ${clock(t)} of ${clock(total)}`,
    talkTitle: 'Talk freely for a minute',
    talkPrompt: 'Tell us about the last project you worked on.',
    talkHelp: 'What was it about? Who worked on it? What went well, and what didn\u2019t?',
    talkAuto: (total, min) => `Ends by itself at ${clock(total)}. Finish works from ${clock(min)}.`,
    finish: 'Finish',
    savingTitle: 'Saving the recording\u2026',
    savingText: 'Into the calibration folder on this computer.',
    busyTitle: 'Stop the recording first',
    busyText: 'A meeting is being transcribed in the app. Stop it there, then press Try again. The recording is still here.',
    tooLongTitle: 'The recording is too long to save',
    tooLongText: (min) => `A calibration recording lasts at most ${min} minute${min === 1 ? '' : 's'}, and this one has reached that. Start again from the quiet part: the name and the mic stay.`,
    startAgain: 'Start again',
    failTitle: 'The recording wasn\u2019t saved',
    failText: (msg) => `Something went wrong: \u201c${msg}\u201d. The recording is still here, so nothing needs to be read again.`,
    doneTitle: (name) => `Recording saved: ${name}`,
    doneText: 'The recording and the sentence timings are in the calibration folder. To analyse them, run this in the app\u2019s folder:',
    doneFiles: 'Files',
    copy: 'Copy the command',
    copied: 'Copied',
    another: 'Calibrate another person',
    back: 'Back to the app',
    noMicTitle: 'The app can\u2019t use the microphone',
    noMicText: 'Allow it once. On a Mac: System Settings \u203a Privacy & Security \u203a Microphone, then turn on Live Transcriber. In a browser: click the microphone icon in the address bar and choose Allow.',
    noDevTitle: 'No microphone is connected',
    noDevText: 'Plug one in, or switch on and pair a Bluetooth mic, then press Try again.',
    scriptTitle: 'The app didn\u2019t answer',
    scriptText: 'Check that it is still running, then press Try again.',
};
const RO = {
    pageTitle: 'Calibrare',
    view: 'Calibrare',
    calibrating: 'Calibrare:',
    stepsLabel: 'Părțile calibrării',
    stQuiet: 'Liniște',
    stRead: 'Propoziții',
    stMixed: 'Mixte',
    stTalk: 'Vorbire liberă',
    stSave: 'Salvare',
    progressLabel: 'Progresul calibrării',
    pause: 'Pauză',
    keySpace: 'Spațiu',
    privacy: 'Înregistrarea rămâne doar pe acest calculator: se salvează în dosarul de calibrare al aplicației și nu se trimite nicăieri.',
    cancel: 'Renunță',
    continue: 'Continuă',
    tryAgain: 'Încearcă din nou',
    introCount: (mixed) => `Calibrare \u00b7 cam ${mixed ? 4 : 3} minute`,
    introTitle: 'Calibrarea unei persoane',
    introLead: (quiet, n) => `Cam 3 minute, la microfonul persoanei: ${quiet} ${de(quiet)}secunde de liniște, ${n} ${de(n)}propoziții scurte citite cu voce tare, apoi un minut de vorbire liberă. Înregistrarea arată cât de tare vorbește persoana și cât de lungi îi sunt pauzele, ca să găsim setările de vorbire potrivite.`,
    fName: 'Nume',
    fNameHint: 'Persoana calibrată: apare în numele fișierului.',
    fMic: 'Microfon',
    fMicHint: 'Cel la care vorbește persoana în ședințe.',
    micDefault: 'Implicit al sistemului',
    micSay: 'Spuneți \u201ebună ziua\u201d: bara ar trebui să se miște.',
    micOk: 'Se aude clar la acest microfon.',
    mcQuiet: 'Se aude foarte încet la acest microfon. Apropiați-l, cam la o palmă de gură, sau verificați că nu e pe mut.',
    mcNone: 'Niciun sunet de la acest microfon. Poate e pe mut sau e a doua cască Bluetooth: un Mac ia sunet doar de la una.',
    fMixed: 'Amestecă engleza cu româna: încă 15 astfel de propoziții (cam un minut în plus)',
    fLang: 'Instrucțiuni în',
    tipsLabel: 'Înainte de început',
    tip1: 'Stați ca într-o ședință, cu microfonul unde va fi.',
    tip2: 'Citiți cu vocea obișnuită. O greșeală nu e o problemă: apăsați Repetă.',
    tip3: 'Ceilalți din sală păstrează liniștea în aceste 3 minute.',
    tipSr: 'Folosiți un cititor de ecran? Puneți căștile, ca vocea lui să nu fie înregistrată odată cu propozițiile.',
    startCal: 'Începe calibrarea',
    quietCount: (n) => `Liniște \u00b7 ${n} ${de(n)}secunde`,
    quietTitle: 'Liniște, vă rog',
    quietHint: (n) => `Măsurăm zgomotul de fond din sală. Vă rugăm pe toți să păstrați liniștea ${n} ${de(n)}secunde.`,
    quietNext: (n) => `Apoi: ${n} ${de(n)}propoziții, pe rând.`,
    stateQuiet: 'Liniște',
    spokeTitle: 'Cineva a vorbit în partea de liniște',
    spokeText: 'Reluăm cele 10 secunde. Vă rugăm pe toți să păstrați liniștea.',
    noisyTitle: 'E prea mult zgomot pentru o calibrare bună',
    noisyText: 'Partea de liniște a fost zgomotoasă de două ori. Închideți ușa, opriți ventilatoarele sau proiectorul de lângă microfon și rugați-i pe ceilalți să tacă sau să aștepte afară.',
    quietAgain: 'Reia partea de liniște',
    anyway: 'Continuă oricum',
    anywayNote: 'Rezultatul poate fi mai puțin exact.',
    count: (n, total, again) => `Propoziția ${n} din ${total}${again ? ' \u00b7 a doua încercare' : ''}`,
    countMixed: (n, total, again) => `Mixte \u00b7 ${n} din ${total}${again ? ' \u00b7 a doua încercare' : ''}`,
    readHint: 'Citiți-o cu voce tare, ca într-o ședință.',
    shortHint: 'Un răspuns scurt: spuneți-l cum i-ați răspunde cuiva.',
    mixedHint: 'Citiți-o așa cum ați spune-o într-o ședință.',
    againHint: 'Citiți-o din nou de la început, când sunteți gata. Prima încercare nu se ia în calcul.',
    tagMixed: 'Română cu cuvinte englezești',
    tagEnglish: 'Engleză',
    stateListen: 'Ascult\u2026',
    stateHear: 'Vă aud',
    stateDone: 'Gata \u00b7 vine următoarea',
    readAgain: 'Repetă',
    skip: 'Sari peste',
    next: 'Următoarea',
    noneTitle: 'Nu am auzit această propoziție',
    noneText: 'Citiți-o cu voce tare sau apăsați Sari peste. Verificați că microfonul nu e pe mut.',
    longTitle: (n) => `Propoziția ${n} a durat mult mai mult decât cer cuvintele ei`,
    longText: 'Dacă a vorbit altcineva sau a fost citită de două ori, repetați-o. Altfel, continuați.',
    itWasFine: 'A fost în regulă',
    shortTitle: 'Încă nu e destul pentru calibrare',
    shortText: (n, need) => `S-au citit doar ${n === 1 ? 'o propoziție' : `${n} ${de(n)}propoziții`} (sunt necesare ${need}).`,
    readMissed: (n) => (n === 1 ? 'Citește propoziția rămasă' : `Citește cele ${n} rămase`),
    startOver: 'De la început',
    stopCal: 'Oprește calibrarea',
    pausedTitle: (w) => (w.part === 'read' ? `Pauză la propoziția ${w.mixed ? 'mixtă ' : ''}${w.n} din ${w.total}`
        : w.part === 'quiet' ? 'Pauză în partea de liniște' : 'Pauză în vorbirea liberă'),
    pausedText: 'Cât timp e pauză nu se înregistrează nimic. Continuați când e din nou liniște.',
    pausedRestart: 'Cât timp e pauză nu se înregistrează nimic. Partea aceasta reîncepe de la început când continuați.',
    lostTitle: 'Microfonul nu mai trimite sunet',
    lostText: (w) => `Poate e deconectat, oprit sau fără baterie. Înregistrarea e oprită ${w.part === 'read' ? `la propoziția ${w.mixed ? 'mixtă ' : ''}${w.n}` : w.part === 'quiet' ? 'în partea de liniște' : 'în vorbirea liberă'}. Conectați microfonul, apoi apăsați Continuă.`,
    lostStill: 'Microfonul tot nu trimite sunet. Verificați-l, apoi apăsați din nou Continuă.',
    talkCount: (t, total) => `Vorbire liberă \u00b7 ${clock(t)} din ${clock(total)}`,
    talkTitle: 'Vorbiți liber un minut',
    talkPrompt: 'Povestiți-ne despre ultimul proiect la care ați lucrat.',
    talkHelp: 'Despre ce a fost? Cine a lucrat la el? Ce a mers bine și ce nu?',
    talkAuto: (total, min) => `Se încheie singur la ${clock(total)}. Butonul Termină merge de la ${clock(min)}.`,
    finish: 'Termină',
    savingTitle: 'Salvăm înregistrarea\u2026',
    savingText: 'În dosarul de calibrare de pe acest calculator.',
    busyTitle: 'Opriți mai întâi înregistrarea',
    busyText: 'În aplicație se transcrie o ședință. Opriți-o acolo, apoi apăsați Încearcă din nou. Înregistrarea e încă aici.',
    tooLongTitle: 'Înregistrarea e prea lungă pentru a fi salvată',
    tooLongText: (min) => `O înregistrare de calibrare durează cel mult ${min === 1 ? 'un minut' : `${min} ${de(min)}minute`}, iar aceasta a ajuns la atât. Reîncepeți cu partea de liniște: numele și microfonul rămân.`,
    startAgain: 'Reîncepe',
    failTitle: 'Înregistrarea nu a fost salvată',
    failText: (msg) => `Ceva n-a mers: \u201e${msg}\u201d. Înregistrarea e încă aici, deci nu trebuie citit nimic din nou.`,
    doneTitle: (name) => `Înregistrare salvată: ${name}`,
    doneText: 'Înregistrarea și momentele propozițiilor sunt în dosarul de calibrare. Pentru analiză, rulați în dosarul aplicației:',
    doneFiles: 'Fișiere',
    copy: 'Copiază comanda',
    copied: 'Copiată',
    another: 'Calibrează altă persoană',
    back: 'Înapoi la aplicație',
    noMicTitle: 'Aplicația nu poate folosi microfonul',
    noMicText: 'Permiteți accesul o dată. Pe Mac: Configurări sistem \u203a Confidențialitate și securitate \u203a Microfon, apoi activați Live Transcriber. Într-un browser: apăsați pictograma microfonului din bara de adrese și alegeți Permite.',
    noDevTitle: 'Nu e conectat niciun microfon',
    noDevText: 'Conectați unul sau porniți și asociați un microfon Bluetooth, apoi apăsați Încearcă din nou.',
    scriptTitle: 'Aplicația nu a răspuns',
    scriptText: 'Verificați că rulează în continuare, apoi apăsați Încearcă din nou.',
};
const STRINGS = { en: EN, ro: RO };
// ---------- how the page hears the reading ----------
const SR = 16000;
/** 32 ms: the frame of the server's voice detectors and of lib/calibrate.ts. */
const FRAME = 512;
const FRAME_SEC = FRAME / SR;
/** Read sentences the analysis needs, of 20; seconds of free talk. */
const MIN_READ = 15;
const MIN_TALK_SEC = 30;
/** A sentence ends this long after the voice stops. */
const NEXT_AFTER_SEC = 2;
/** With no voice this long, the page says it heard nothing (once). */
const NONE_AFTER_SEC = 10;
/**
 * Quiet a sentence keeps at most, before its speech and after it: a sentence that waits longer (nothing heard yet, or a
 * question waiting for its answer) drops the rest as it comes, so a person away from the screen doesn't fill the
 * recording. Longer than NEXT_AFTER_SEC, so a sentence that moves on by itself never loses any.
 */
const IDLE_KEEP_SEC = 3;
/** The page stops recording this long before the server's limit (ScriptResponse.maxSec), so what it sends is taken. */
const LIMIT_MARGIN_SEC = 1;
/** A mark starts this long before the speech the page heard, and ends this long after it. */
const BEFORE_SEC = 0.5;
const AFTER_SEC = 1;
/** Speech: a frame this much above the quiet part's noise, at least this loud, for 3 frames (96 ms) in a row. */
const SPEECH_ABOVE_DB = 10;
const SPEECH_FLOOR_DB = -55;
/** A burst in the quiet part: 12 dB above the noise so far for 8 frames (0.26 s). */
const BURST_ABOVE_DB = 12;
const BURST_FRAMES = 8;
/** How long a sentence's words take: about 2.6 words a second, at least 0.4 s (a short reply). */
const expectedSec = (item) => Math.max(0.4, item.text.split(/\s+/).length / 2.6);
/** Longer than this, the page asks whether it was fine: three times as long, and 4 s more at least. */
const tooLongSec = (expected) => Math.max(3 * expected, expected + 4);
const r3 = (x) => Math.round(x * 1000) / 1000;
const percentile = (values, p) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? -120;
};
let lang = 'ro';
let screen = 'intro';
let hold = null;
let holdText = '';
let script = null;
let name = '';
let mixed = false;
let deviceId = '';
let inputs = [];
let capture = null;
let opening = false;
/** A mic was picked while another was opening (openMic). */
let reopen = false;
// The recording: what the mic sent while a part was running, minus the tries read again.
let chunks = [];
let length = 0;
let recording = false;
const marks = new Map();
let noiseDb = -70;
// Frame levels of the mic, also when nothing is recorded (the meter, the mic check).
let frameSum = 0;
let frameCount = 0;
// The mic check on Before you start.
let checkFrames = [];
let checkRun = 0;
let checkPeak = -120;
let checkState = '';
// The quiet part.
let quietFrames = [];
let bursts = 0;
let burstRun = 0;
let noisy = false;
let spoke = false;
/** After a voice restarted the quiet part: the level that counts as the voice, and the quiet frames since it stopped. */
let settleDb = null;
let settled = 0;
// The sentences: the items of this pass, the one on screen and where each one's window started.
let pass = 'read';
let queue = [];
let pos = 0;
let starts = [];
let cur = null;
// The free talk.
let talkStart = 0;
let talkShown = -1;
let paused = null;
let saved = null;
const now = () => length / SR;
const t = () => STRINGS[lang];
function append(samples) {
    chunks.push(samples.slice());
    length += samples.length;
}
/** Drops the recording after `sec` seconds: a try read again, a part restarted after a pause. */
function truncate(sec) {
    const keep = Math.max(0, Math.round(sec * SR));
    if (keep >= length)
        return;
    const kept = [];
    let n = 0;
    for (const chunk of chunks) {
        if (n + chunk.length <= keep) {
            kept.push(chunk);
            n += chunk.length;
            continue;
        }
        if (keep > n)
            kept.push(chunk.subarray(0, keep - n));
        break;
    }
    chunks = kept;
    length = keep;
}
function onChunk(buffer) {
    const samples = new Float32Array(buffer, 4); // one mic: its 1600 samples (pcm-worklet.ts)
    let from = 0;
    for (let i = 0; i < samples.length; i++) {
        frameSum += samples[i] * samples[i];
        if (++frameCount < FRAME)
            continue;
        const db = 10 * Math.log10(frameSum / FRAME + 1e-12);
        frameSum = 0;
        frameCount = 0;
        // Frame by frame, so a part that ends or restarts in the middle of a chunk takes exactly the samples before it.
        if (recording)
            append(samples.subarray(from, i + 1));
        from = i + 1;
        onFrame(db);
    }
    if (recording && from < samples.length)
        append(samples.subarray(from));
}
function onFrame(db) {
    showMeter(db);
    if (screen === 'intro')
        micCheck(db);
    if (!recording || paused)
        return;
    if (script && now() >= script.maxSec - LIMIT_MARGIN_SEC)
        return tooLong();
    if (screen === 'quiet')
        quietFrame(db);
    else if (screen === 'read')
        readFrame(db);
    else if (screen === 'talk')
        talkFrame();
}
// ---------- the view ----------
const view = () => document.getElementById('calibrate');
const ref = (name) => view().querySelector(`[data-ref="${name}"]`);
const esc = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const ICONS = {
    lock: '<rect x="5" y="11" width="14" height="10" rx="2"></rect><path d="M8 11V7a4 4 0 0 1 8 0v4"></path>',
    check: '<path d="M20 6 9 17l-5-5"></path>',
    warn: '<path d="M12 3 2 21h20L12 3z"></path><path d="M12 10v5"></path><path d="M12 18h.01"></path>',
    bad: '<circle cx="12" cy="12" r="9"></circle><path d="M12 7v6"></path><path d="M12 16h.01"></path>',
    info: '<circle cx="12" cy="12" r="9"></circle><path d="M12 11v6"></path><path d="M12 7.5h.01"></path>',
};
const icon = (kind, cls = '') => `<svg${cls ? ` class="${cls}"` : ''} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[kind]}</svg>`;
const button = (act, label, { cls = 'ghost', key = '', disabled = false, attrs = '' } = {}) => `<button type="button" class="${cls}" data-act="${act}"${disabled ? ' disabled' : ''}${key ? ` aria-keyshortcuts="${key === t().keySpace ? 'Space' : key}"` : ''}${attrs}>${esc(label)}${key ? `<kbd aria-hidden="true">${esc(key)}</kbd>` : ''}</button>`;
/** A message: warnings and information as a status, failures as an alert. */
function banner(kind, title, text, buttons = '', note = '') {
    const role = kind === 'bad' ? 'alert' : 'status';
    return `<div class="cal-banner is-${kind}" role="${role}" data-ref="banner">${icon(kind === 'ok' ? 'check' : kind, `is-${kind === 'info' ? 'ok' : kind}`)}`
        + `<strong>${esc(title)}</strong><p>${esc(text)}</p>${note ? `<p>${esc(note)}</p>` : ''}${buttons ? `<div class="cal-buttons">${buttons}</div>` : ''}</div>`;
}
const where = () => (screen === 'quiet' ? { part: 'quiet' } : screen === 'talk' ? { part: 'talk' }
    : { part: 'read', n: cur?.n ?? 1, total: cur?.total ?? 20, mixed: pass === 'mixed' });
const readItems = () => (script?.items ?? []).filter((i) => i.kind === 'read');
const mixedItems = () => (script?.items ?? []).filter((i) => i.kind === 'mixed' || i.kind === 'english');
const readMarked = () => readItems().filter((i) => marks.has(i.id)).length;
function micLabel() {
    if (!deviceId)
        return t().micDefault;
    return inputs.find((d) => d.deviceId === deviceId)?.label || t().micDefault;
}
/** The parts of the calibration, the current one marked; on Before you start none is current yet. */
function stepsHtml() {
    const keys = ['stQuiet', 'stRead', ...(mixed ? ['stMixed'] : []), 'stTalk', 'stSave'];
    const index = { intro: -1, quiet: 0, read: pass === 'mixed' ? 2 : 1, talk: mixed ? 3 : 2, saving: keys.length - 1, done: keys.length }[screen];
    return keys.map((k, i) => `<li${i < index ? ' class="done"' : i === index ? ' aria-current="step"' : ''}>${esc(t()[k])}</li>`).join('');
}
function progress() {
    const reads = readItems().length;
    const mix = mixed ? mixedItems().length : 0;
    const total = 1 + reads + mix + 6 + 1;
    let done = 0;
    if (screen === 'quiet')
        done = 0;
    else if (screen === 'read')
        done = 1 + (pass === 'mixed' ? reads + pos : Math.min(reads, pass === 'read' ? pos : reads));
    else if (screen === 'talk')
        done = 1 + reads + mix + Math.min(6, (6 * (now() - talkStart)) / (script?.freeTalkSec ?? 60));
    else if (screen === 'saving')
        done = total - 1;
    else if (screen === 'done')
        done = total;
    return Math.round((100 * done) / total);
}
/** The control that has the focus in the view, as a selector that finds it again after a re-render. */
function focusKey() {
    const el = document.activeElement;
    if (!el || !view().contains(el))
        return null;
    if (el.dataset.ref)
        return `[data-ref="${el.dataset.ref}"]`;
    if (el.dataset.act)
        return `[data-act="${el.dataset.act}"]`;
    if (el.dataset.lang)
        return `[data-lang="${el.dataset.lang}"]`;
    return null;
}
/** The whole view for the current screen; the focus stays on the same control when it is still there. */
function render() {
    const s = t();
    const root = view();
    const keep = focusKey();
    root.lang = lang;
    root.setAttribute('aria-label', s.view);
    document.title = `${s.pageTitle} \u00b7 Live Transcriber`;
    const recordingStep = screen === 'quiet' || screen === 'read' || screen === 'talk';
    const who = screen === 'intro'
        ? `<div class="cal-who"><strong>${esc(s.view)}</strong></div>`
        : `<div class="cal-who"><span>${esc(s.calibrating)}</span><strong data-ref="name">${esc(name)}</strong><span class="cal-mic" data-mic="1">${esc(micLabel())}</span></div>`;
    const pauseButton = recordingStep ? button('pause', s.pause, { key: 'Esc', disabled: Boolean(paused) }) : '<span></span>';
    const pct = progress();
    root.innerHTML = `<div class="cal-top">${who}<ol class="cal-steps" aria-label="${esc(s.stepsLabel)}">${stepsHtml()}</ol>${pauseButton}</div>`
        + `<div class="cal-progress" role="progressbar" aria-label="${esc(s.progressLabel)}" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100" data-ref="progress"><span style="width: ${pct}%"></span></div>`
        + `<div class="cal-stage" data-ref="stage">${stageHtml()}</div>${footHtml()}`
        + `<p class="cal-privacy">${icon('lock')}<span>${esc(s.privacy)}</span></p>`;
    if (screen === 'intro')
        wireIntro();
    const again = keep ? root.querySelector(keep) : null;
    if (again && !again.disabled) {
        again.focus();
        if (again instanceof HTMLInputElement && again.type === 'text')
            again.setSelectionRange(again.value.length, again.value.length);
    }
    else
        focusHold();
}
/** A banner that holds the calibration gets the focus on its first button, so Enter or Space answers it. */
function focusHold() {
    if (!hold && !paused)
        return;
    ref('banner')?.querySelector('button.primary, button')?.focus();
}
function stageHtml() {
    const s = t();
    if (hold === 'toolong') {
        const min = Math.max(1, Math.round((script?.maxSec ?? 480) / 60));
        return banner('bad', s.tooLongTitle, s.tooLongText(min), button('stop', s.startAgain, { cls: 'primary' }));
    }
    if (paused) {
        const w = where();
        const restart = screen !== 'read';
        return paused.lost
            ? banner('bad', s.lostTitle, paused.still ? s.lostStill : s.lostText(w), button('continue', s.continue, { cls: 'primary' }) + button('stop', s.stopCal))
            : banner('info', s.pausedTitle(w), restart ? s.pausedRestart : s.pausedText, button('continue', s.continue, { cls: 'primary' }) + button('over', s.startOver) + button('stop', s.stopCal));
    }
    if (screen === 'intro') {
        // A mic or a script that failed: the message above the card, which keeps the mic menu to pick another one.
        const failed = hold === 'script' ? banner('bad', s.scriptTitle, s.scriptText, button('script', s.tryAgain, { cls: 'primary' }))
            : hold === 'mic' ? banner('bad', holdText === 'denied' ? s.noMicTitle : s.noDevTitle, holdText === 'denied' ? s.noMicText : s.noDevText, button('mic', s.tryAgain, { cls: 'primary' }))
                : '';
        return failed + introHtml();
    }
    if (screen === 'quiet') {
        if (hold === 'noisy')
            return banner('warn', s.noisyTitle, s.noisyText, button('quiet', s.quietAgain, { cls: 'primary' }) + button('anyway', s.anyway), s.anywayNote);
        const n = script?.silenceSec ?? 10;
        return `${spoke ? banner('warn', s.spokeTitle, s.spokeText) : ''}<p class="cal-count">${esc(s.quietCount(n))}</p>`
            + `<p class="cal-big" data-ref="left" aria-hidden="true">${Math.max(0, Math.ceil(n - now()))}</p>`
            + `<h2 class="cal-title">${esc(s.quietTitle)}</h2><p class="cal-hint">${esc(s.quietHint(n))}</p>`
            + `<p class="cal-hint cal-then">${esc(s.quietNext(readItems().length))}</p>`;
    }
    if (screen === 'read') {
        if (hold === 'short') {
            const missing = readItems().filter((i) => !marks.has(i.id)).length;
            return banner('warn', s.shortTitle, s.shortText(readMarked(), MIN_READ), button('missed', s.readMissed(missing), { cls: 'primary' }) + button('over', s.startOver));
        }
        return readingHtml();
    }
    if (screen === 'talk') {
        const total = script?.freeTalkSec ?? 60;
        const sec = Math.floor(now() - talkStart);
        return `<p class="cal-count" data-ref="talkCount">${esc(s.talkCount(sec, total))}</p><p class="cal-big" data-ref="clock" aria-hidden="true">${clock(sec)}</p>`
            + `<h2 class="cal-title">${esc(s.talkTitle)}</h2><p class="cal-sentence prompt">${esc(s.talkPrompt)}</p><p class="cal-hint">${esc(s.talkHelp)}</p>`;
    }
    if (screen === 'saving') {
        if (hold === 'busy')
            return banner('warn', s.busyTitle, s.busyText, button('save', s.tryAgain, { cls: 'primary' }) + button('stop', s.stopCal));
        if (hold === 'fail')
            return banner('bad', s.failTitle, s.failText(holdText), button('save', s.tryAgain, { cls: 'primary' }) + button('stop', s.stopCal));
        return `<h2 class="cal-title">${esc(s.savingTitle)}</h2><p class="cal-hint">${esc(s.savingText)}</p>`;
    }
    // done
    const files = saved ? `<p class="cal-label">${esc(s.doneFiles)}</p><pre class="cal-code" data-ref="files">${esc(saved.wav)}\n${esc(saved.marks)}</pre>` : '';
    return `<div class="cal-card">${banner('ok', s.doneTitle(name), s.doneText)}`
        + `<pre class="cal-code" data-ref="command">${esc(saved?.command ?? '')}</pre>${files}`
        + `<div class="cal-buttons cal-between">${button('copy', s.copy)}<div class="cal-buttons">${button('another', s.another)}${button('back', s.back, { cls: 'primary' })}</div></div></div>`;
}
function readingHtml() {
    const s = t();
    const c = cur; // the reading screen always has a sentence
    const item = c.item;
    const isMixed = pass === 'mixed';
    const count = isMixed ? s.countMixed(c.n, c.total, c.again) : s.count(c.n, c.total, c.again);
    const tag = item.kind === 'mixed' ? s.tagMixed : item.kind === 'english' ? s.tagEnglish : '';
    const hint = c.again ? s.againHint : item.short ? s.shortHint : isMixed ? s.mixedHint : s.readHint;
    const notice = c.long
        ? banner('warn', s.longTitle(c.n), s.longText, button('fine', s.itWasFine, { cls: 'primary' }) + button('again', s.readAgain))
        : c.none ? banner('warn', s.noneTitle, s.noneText) : '';
    return `${notice}<p class="cal-count" data-ref="count">${esc(count)}</p>${tag ? `<span class="cal-lang">${esc(tag)}</span>` : ''}`
        + `<p class="cal-sentence${item.short ? ' short' : ''}" lang="${item.lang}" aria-live="polite" data-ref="sentence" data-id="${esc(item.id)}">${esc(item.text)}</p>`
        + `<p class="cal-hint">${esc(hint)}</p>`;
}
function footHtml() {
    const s = t();
    if (screen === 'intro' || screen === 'saving' || screen === 'done' || paused || hold)
        return '';
    const meter = `<div class="cal-listen" data-mic="1" data-state="${screen === 'quiet' ? 'done' : 'listen'}" data-ref="listen"><span class="cal-mic" data-mic="1" aria-hidden="true"></span>`
        + `<div class="meter" aria-hidden="true"><div class="meter-fill" data-ref="meter"></div></div>`
        + `<span class="cal-state" data-ref="state">${esc(screen === 'quiet' ? s.stateQuiet : s.stateListen)}</span></div>`;
    let actions = '';
    if (screen === 'read') {
        actions = button('again', s.readAgain, { key: 'R' }) + button('skip', s.skip, { key: 'S' }) + button('next', s.next, { cls: 'primary', key: s.keySpace });
    }
    else if (screen === 'talk') {
        const total = script?.freeTalkSec ?? 60;
        actions = `<span class="cal-say">${esc(s.talkAuto(total, MIN_TALK_SEC))}</span>`
            + button('finish', s.finish, { cls: 'primary', key: 'Enter', disabled: now() - talkStart < MIN_TALK_SEC });
    }
    return `<div class="cal-foot">${meter}<div class="cal-actions" data-ref="actions">${actions}</div></div>`;
}
function introHtml() {
    const s = t();
    const quiet = script?.silenceSec ?? 10;
    const mics = [`<option value="">${esc(s.micDefault)}</option>`, ...inputs.map((d) => `<option value="${esc(d.deviceId)}">${esc(d.label)}</option>`)].join('');
    const tips = [s.tip1, s.tip2, s.tip3, s.tipSr].map((x) => `<li>${esc(x)}</li>`).join('');
    const langs = ['ro', 'en'].map((l) => `<button type="button" role="radio" lang="${l}" data-lang="${l}" aria-checked="${l === lang}" tabindex="${l === lang ? 0 : -1}">${l === 'ro' ? 'Română' : 'English'}</button>`).join('');
    return `<div class="cal-card"><p class="cal-count">${esc(s.introCount(mixed))}</p>`
        + `<h2 class="cal-title">${esc(s.introTitle)}</h2><p class="cal-lead">${esc(s.introLead(quiet, readItems().length || 20))}</p>`
        + '<div class="cal-grid">'
        + `<label class="cal-field">${esc(s.fName)}<input type="text" data-ref="nameField" autocomplete="off" maxlength="60" value="${esc(name)}"><span class="hint">${esc(s.fNameHint)}</span></label>`
        + `<label class="cal-field">${esc(s.fMic)}<select data-ref="micField">${mics}</select><span class="hint">${esc(s.fMicHint)}</span></label></div>`
        + `<div class="cal-miccheck" data-mic="1"><span class="cal-mic" data-mic="1" aria-hidden="true"></span><div class="meter" aria-hidden="true"><div class="meter-fill" data-ref="meter"></div></div>`
        + `<span class="cal-say">${esc(s.micSay)}</span><span data-ref="check" role="status">${checkHtml()}</span></div>`
        + `<label class="check"><input type="checkbox" data-ref="mixedField"${mixed ? ' checked' : ''}> ${esc(s.fMixed)}</label>`
        + `<p class="cal-label">${esc(s.tipsLabel)}</p><ul class="cal-tips">${tips}</ul>`
        + '<div class="cal-buttons cal-between">'
        + `<div class="cal-buttons"><span class="cal-label" id="calLang">${esc(s.fLang)}</span><div class="cal-seg" role="radiogroup" aria-labelledby="calLang">${langs}</div></div>`
        + `<div class="cal-buttons">${button('cancel', s.cancel)}${button('start', s.startCal, { cls: 'primary', disabled: !canStart() })}</div></div></div>`;
}
function checkHtml() {
    const s = t();
    if (checkState === 'ok')
        return `<span class="cal-status is-ok">${icon('check')}${esc(s.micOk)}</span>`;
    if (checkState === 'quiet')
        return `<span class="cal-status is-warn">${icon('warn')}${esc(s.mcQuiet)}</span>`;
    if (checkState === 'none')
        return `<span class="cal-status is-bad">${icon('bad')}${esc(s.mcNone)}</span>`;
    return '';
}
/** The script on hand is the one the mixed box asks for: with its mixed sentences when ticked, without them when not. */
const scriptFits = () => Boolean(script) && (mixedItems().length > 0) === mixed;
const canStart = () => Boolean(name.trim() && capture && scriptFits());
function wireIntro() {
    const nameField = ref('nameField');
    const micField = ref('micField');
    const mixedField = ref('mixedField');
    if (!nameField || !micField || !mixedField)
        return;
    micField.value = inputs.some((d) => d.deviceId === deviceId) ? deviceId : '';
    nameField.addEventListener('input', () => {
        name = nameField.value;
        updateStart();
    });
    micField.addEventListener('change', () => {
        deviceId = micField.value;
        openMic();
    });
    mixedField.addEventListener('change', async () => {
        mixed = mixedField.checked;
        const loading = loadScript(); // the script is dropped at once: Start waits for the one the box asks for
        updateStart();
        await loading;
        if (hold)
            return render();
        const count = view().querySelector('.cal-card > .cal-count');
        if (count)
            count.textContent = t().introCount(mixed);
        updateStart();
    });
}
function updateStart() {
    const start = view().querySelector('[data-act="start"]');
    if (start)
        start.disabled = !canStart();
}
function showMeter(db) {
    const fill = ref('meter');
    if (fill)
        fill.style.width = `${Math.max(0, Math.min(100, ((db + 60) / 60) * 100))}%`;
}
function setState(state, label) {
    const listen = ref('listen');
    if (!listen || listen.dataset.state === state)
        return;
    listen.dataset.state = state;
    ref('state').textContent = label;
}
// ---------- before you start: the mic check ----------
/** Heard clearly, too quiet, or no sound at all for 3 s: what the mic check says under its meter. */
function micCheck(db) {
    checkFrames.push(db);
    if (checkFrames.length > 94)
        checkFrames.shift(); // the last 3 s
    let next = checkState;
    if (checkFrames.length === 94 && checkFrames.every((x) => x < -100))
        next = 'none'; // digital silence
    else {
        const noise = percentile(checkFrames, 0.2);
        checkRun = db > Math.max(noise + 15, -65) ? checkRun + 1 : 0;
        if (checkRun)
            checkPeak = Math.max(checkPeak, db);
        if (checkRun >= 5)
            next = checkPeak < -42 ? 'quiet' : 'ok';
        else if (checkState === 'none')
            next = '';
    }
    if (next === checkState)
        return;
    checkState = next;
    const el = ref('check');
    if (el)
        el.innerHTML = checkHtml();
}
// ---------- the quiet part ----------
function startQuiet() {
    screen = 'quiet';
    hold = null;
    truncate(0);
    marks.clear();
    quietFrames = [];
    burstRun = 0;
    noisy = false;
    settleDb = null;
    render();
    record();
}
function quietFrame(db) {
    const n = script?.silenceSec ?? 10;
    if (settleDb !== null) {
        // The voice that restarted the part may go on: nothing is kept until it has stopped for 8 frames.
        settled = db > settleDb ? 0 : settled + 1;
        truncate(0);
        if (settled >= BURST_FRAMES)
            settleDb = null;
        return;
    }
    quietFrames.push(db);
    if (now() >= 1 && !noisy) {
        const threshold = Math.max(percentile(quietFrames, 0.2) + BURST_ABOVE_DB, -60);
        burstRun = db > threshold ? burstRun + 1 : 0;
        if (burstRun >= BURST_FRAMES) {
            if (bursts++ === 0) {
                // Someone spoke: the 10 seconds start again, once, after the voice. A second time, the part runs to its end and
                // is called noisy.
                spoke = true;
                settleDb = threshold;
                settled = 0;
                truncate(0);
                quietFrames = [];
                burstRun = 0;
                render();
                return;
            }
            noisy = true;
        }
    }
    const left = ref('left');
    if (left)
        left.textContent = String(Math.max(0, Math.ceil(n - now())));
    if (now() < n)
        return;
    noiseDb = percentile(quietFrames, 0.2);
    marks.set('S', { id: 'S', start: 0, end: r3(now()) });
    recording = false;
    if (noisy) {
        hold = 'noisy';
        render();
        return;
    }
    startPass('read', readItems());
}
// ---------- the sentences ----------
function startPass(kind, items) {
    screen = 'read';
    hold = null;
    spoke = false;
    pass = kind;
    queue = items;
    pos = 0;
    starts = [];
    showItem(false);
}
/** The sentence at `pos`, its window starting now. */
function showItem(again) {
    const item = queue[pos];
    const part = pass === 'mixed' ? mixedItems() : readItems();
    starts[pos] = now();
    cur = { item, n: part.indexOf(item) + 1, total: part.length, start: now(), first: null, last: null, run: 0, dropped: 0, again, none: false, long: false };
    if (!paused && !hold && updateReading()) {
        refreshTop();
        setState('listen', t().stateListen);
    }
    else
        render();
    record();
}
/**
 * The reading screen for the sentence on screen, in place: the sentence's element stays (a live region, so a screen
 * reader reads each new sentence out) and only its words and what is around it change. False when it isn't there.
 */
function updateReading() {
    const stage = ref('stage');
    const sentence = ref('sentence');
    if (!stage || !sentence || !cur)
        return false;
    const tmp = document.createElement('div');
    tmp.innerHTML = readingHtml();
    const fresh = tmp.querySelector('[data-ref="sentence"]'); // readingHtml() always has it
    sentence.className = fresh.className;
    sentence.lang = fresh.lang;
    sentence.dataset.id = fresh.dataset.id;
    sentence.textContent = fresh.textContent;
    for (const child of [...stage.children])
        if (child !== sentence)
            child.remove();
    const nodes = [...tmp.childNodes];
    const at = nodes.indexOf(fresh);
    sentence.before(...nodes.slice(0, at));
    sentence.after(...nodes.slice(at + 1));
    return true;
}
/** The steps and the progress, without touching the rest of the view. */
function refreshTop() {
    const steps = view().querySelector('.cal-steps');
    if (steps)
        steps.innerHTML = stepsHtml();
    const bar = ref('progress');
    if (bar) {
        const pct = progress();
        bar.setAttribute('aria-valuenow', String(pct));
        bar.firstElementChild.style.width = `${pct}%`;
    }
}
function readFrame(db) {
    const c = cur;
    let tNow = now();
    if (db > Math.max(noiseDb + SPEECH_ABOVE_DB, SPEECH_FLOOR_DB)) {
        c.run++;
        if (c.run >= 3) {
            c.first ??= Math.max(c.start, tNow - c.run * FRAME_SEC);
            c.last = tNow;
        }
    }
    else {
        c.run = 0;
        const quietFrom = c.last ?? c.start;
        if (tNow - quietFrom > IDLE_KEEP_SEC) {
            c.dropped += tNow - (quietFrom + IDLE_KEEP_SEC);
            truncate(quietFrom + IDLE_KEEP_SEC);
            tNow = now();
        }
    }
    const s = t();
    if (c.first === null || c.last === null) {
        if (!c.none && tNow - c.start + c.dropped >= NONE_AFTER_SEC) {
            c.none = true;
            redrawNotice();
        }
        return;
    }
    const expected = expectedSec(c.item);
    const span = c.last - c.first;
    const quietFor = tNow - c.last;
    if (quietFor < 0.5)
        setState('speech', s.stateHear);
    else if (span >= expected / 3)
        setState('done', s.stateDone);
    else
        setState('listen', s.stateListen);
    if (c.long || quietFor < NEXT_AFTER_SEC || span < expected / 3)
        return;
    if (span > tooLongSec(expected)) {
        c.long = true; // the person says whether it was fine; the recording goes on meanwhile
        redrawNotice();
        return;
    }
    finishItem(true);
}
/** The banner above the sentence: nothing heard, or much too long (its first button takes the focus). */
function redrawNotice() {
    if (!updateReading())
        return;
    if (cur?.long)
        ref('banner')?.querySelector('button.primary')?.focus();
}
/**
 * The sentence ends: with its mark (speech was heard and kept), or without (skipped, or nothing heard). Without one, its
 * audio is dropped too, as Read again drops a try: a sentence read and then skipped would otherwise stay in the
 * recording with no mark, and the analysis would count its lines as lines no sentence explains (false lines).
 */
function finishItem(keep) {
    const c = cur;
    if (keep && c.first !== null && c.last !== null) {
        marks.set(c.item.id, { id: c.item.id, start: r3(Math.max(c.start, c.first - BEFORE_SEC)), end: r3(Math.min(now(), c.last + AFTER_SEC)) });
    }
    else {
        marks.delete(c.item.id);
        truncate(c.start);
    }
    pos++;
    if (pos < queue.length)
        return showItem(false);
    endPass();
}
function endPass() {
    if (pass !== 'mixed' && readMarked() < MIN_READ) {
        recording = false;
        hold = 'short';
        render();
        return;
    }
    if (pass !== 'mixed' && mixed && mixedItems().length)
        return startPass('mixed', mixedItems()); // canStart makes sure they are there
    startTalk();
}
/** The recording reached the server's limit: nothing more is recorded, and the person starts again (Before you start). */
function tooLong() {
    recording = false;
    hold = 'toolong';
    render();
}
/**
 * Read again: the sentence on screen once more, its try dropped from the recording; before any speech on it, the one
 * before it (the slip is noticed once the next sentence is up).
 */
function readAgain() {
    const c = cur;
    if (c.first === null && pos > 0) {
        pos--;
        marks.delete(queue[pos].id);
        truncate(starts[pos]);
    }
    else
        truncate(c.start);
    showItem(true);
}
// ---------- the free talk ----------
function startTalk() {
    screen = 'talk';
    hold = null;
    talkStart = now();
    talkShown = -1;
    render();
    record();
}
function talkFrame() {
    const total = script?.freeTalkSec ?? 60;
    const sec = now() - talkStart;
    if (Math.floor(sec) !== talkShown) {
        talkShown = Math.floor(sec);
        const count = ref('talkCount');
        if (count)
            count.textContent = t().talkCount(talkShown, total);
        const clockEl = ref('clock');
        if (clockEl)
            clockEl.textContent = clock(talkShown);
        const finish = view().querySelector('[data-act="finish"]');
        if (finish)
            finish.disabled = sec < MIN_TALK_SEC;
        refreshTop();
    }
    if (sec >= total)
        endTalk();
}
function endTalk() {
    marks.set('F', { id: 'F', start: r3(talkStart), end: r3(now()) });
    recording = false;
    closeMic();
    save();
}
// ---------- pause, a lost mic ----------
/** Starts recording the part on screen; with the mic gone, it pauses at once. */
function record() {
    recording = true;
    if (!capture?.slots[0]?.stream)
        pause(true);
}
/** Esc or a mic that stopped: nothing is recorded until Continue, and what the part had of the sentence on screen is dropped. */
function pause(lost = false) {
    if (screen !== 'quiet' && screen !== 'read' && screen !== 'talk')
        return;
    if (paused) {
        if (lost && !paused.lost) {
            paused = { lost: true, still: false };
            render();
        }
        return;
    }
    if (!recording)
        return; // a message is up: it holds the recording already
    recording = false;
    if (screen === 'quiet')
        truncate(0);
    else if (screen === 'read')
        truncate(cur.start);
    else
        truncate(talkStart);
    paused = { lost, still: false };
    render();
}
async function resume() {
    if (!paused)
        return;
    if (paused.lost || !capture?.slots[0]?.stream) {
        await capture?.reattach(0, deviceId);
        if (!capture?.slots[0]?.stream) {
            paused = { lost: true, still: true };
            render();
            return;
        }
    }
    paused = null;
    if (screen === 'quiet')
        startQuiet();
    else if (screen === 'talk')
        startTalk();
    else
        showItem(cur.again);
}
/** Back to Before you start, with the name and the mic: the recording and its marks are dropped. */
function stopCalibrating() {
    recording = false;
    paused = null;
    hold = null;
    truncate(0);
    marks.clear();
    bursts = 0;
    spoke = false;
    saved = null;
    screen = 'intro';
    render();
    if (!capture)
        openMic();
}
function startOver() {
    paused = null;
    hold = null;
    bursts = 0;
    spoke = false;
    startQuiet();
}
// ---------- the mic ----------
function closeMic() {
    capture?.close();
    capture = null;
}
/** The main page's choice of noise suppression (Settings), as the meeting will be recorded. */
function noiseSuppression() {
    try {
        return JSON.parse(localStorage.getItem('noise')) === true;
    }
    catch {
        return false;
    }
}
/** The main page's Mic 1, as the starting choice. */
function savedMic() {
    try {
        const picks = JSON.parse(localStorage.getItem('mics'));
        return Array.isArray(picks) && typeof picks[0]?.id === 'string' ? picks[0].id : '';
    }
    catch {
        return '';
    }
}
async function openMic() {
    if (opening) {
        reopen = true; // another mic was picked while this one opens: it is opened next, so the one shown is the one recorded
        return;
    }
    opening = true;
    do {
        reopen = false;
        closeMic();
        checkFrames = [];
        checkRun = 0;
        checkPeak = -120;
        checkState = '';
        for (;;) {
            try {
                capture = await openCapture([deviceId], {
                    noiseSuppression: noiseSuppression(),
                    muted: [false],
                    onChunk,
                    onChange: () => {
                        if (!capture?.slots[0]?.stream)
                            pause(true);
                    },
                });
                if (hold === 'mic')
                    hold = null;
            }
            catch (err) {
                capture = null;
                const denied = err?.name === 'NotAllowedError' || err?.name === 'SecurityError';
                if (deviceId && !denied && !reopen) {
                    deviceId = ''; // the main page's mic is not connected: the system's default instead
                    continue;
                }
                if (!reopen) {
                    hold = 'mic';
                    holdText = denied ? 'denied' : 'missing';
                }
            }
            break;
        }
    } while (reopen);
    opening = false;
    await refreshInputs(); // the names come once the mic is allowed
    if (screen === 'intro')
        render();
}
async function refreshInputs() {
    ({ inputs } = await listInputs());
    if (deviceId && !inputs.some((d) => d.deviceId === deviceId))
        deviceId = '';
}
// ---------- the script, saving ----------
/** The newest script asked for: an answer to an older request (the mixed box ticked again meanwhile) is not the box's. */
let scriptLoad = 0;
/**
 * The script for the mixed box as it is now. Until it comes there is none, so Start waits (canStart); an older request
 * that answers later changes nothing. Without the stale check, ticking the box twice quickly could leave a script
 * without mixed sentences under a ticked box, and the mixed part would start with no sentence and stop the page.
 */
async function loadScript() {
    const load = ++scriptLoad;
    script = null;
    try {
        const res = await fetch(`/calibrate/script${mixed ? '?mixed=1' : ''}`);
        if (!res.ok)
            throw new Error(`HTTP ${res.status}`);
        const body = await res.json();
        if (load !== scriptLoad)
            return;
        script = body;
        if (hold === 'script')
            hold = null;
    }
    catch {
        if (load !== scriptLoad)
            return;
        script = null;
        hold = 'script';
    }
}
function recordingBody() {
    const all = new Float32Array(length);
    let at = 0;
    for (const chunk of chunks) {
        all.set(chunk, at);
        at += chunk.length;
    }
    return all;
}
async function save() {
    screen = 'saving';
    hold = null;
    if (script && now() > script.maxSec - LIMIT_MARGIN_SEC)
        return tooLong();
    render();
    const query = new URLSearchParams();
    if (mixed)
        query.set('mixed', '1');
    if (name.trim())
        query.set('name', name.trim());
    const sorted = [...marks.values()].sort((a, b) => a.start - b.start);
    try {
        const res = await fetch(`/calibrate/recording?${query}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream', 'X-Marks': JSON.stringify(sorted) },
            body: recordingBody(),
        });
        const body = await res.json().catch(() => null);
        if (res.ok && body && 'command' in body) {
            saved = body;
            screen = 'done';
        }
        else if (res.status === 409)
            hold = 'busy';
        else if (res.status === 413)
            hold = 'toolong'; // Try again would send the same recording, and be refused again
        else {
            hold = 'fail';
            holdText = (body && 'message' in body && body.message) || `HTTP ${res.status}`;
        }
    }
    catch (err) {
        hold = 'fail';
        holdText = err?.message ?? String(err);
    }
    render();
}
// ---------- keys and buttons ----------
async function act(action, target) {
    if (action === 'cancel' || action === 'back') {
        closeMic();
        location.href = '/';
    }
    else if (action === 'start' && canStart()) {
        name = name.trim();
        checkState = '';
        bursts = 0;
        spoke = false;
        startQuiet();
    }
    else if (action === 'pause')
        pause();
    else if (action === 'continue')
        await resume();
    else if (action === 'over')
        startOver();
    else if (action === 'stop')
        stopCalibrating();
    else if (action === 'quiet') {
        bursts = 0;
        spoke = false;
        startQuiet();
    }
    else if (action === 'anyway')
        startPass('read', readItems());
    else if (action === 'again' && screen === 'read' && !hold && !paused)
        readAgain();
    else if (action === 'skip' && screen === 'read' && !hold && !paused)
        finishItem(false);
    else if (action === 'next' && screen === 'read' && !hold && !paused)
        finishItem(true);
    else if (action === 'fine' && screen === 'read')
        finishItem(true);
    else if (action === 'missed') {
        hold = null;
        startPass('missed', readItems().filter((i) => !marks.has(i.id)));
    }
    else if (action === 'finish' && screen === 'talk' && !paused && now() - talkStart >= MIN_TALK_SEC)
        endTalk();
    else if (action === 'save')
        save();
    else if (action === 'copy' && saved) {
        await navigator.clipboard?.writeText(saved.command).catch(() => { });
        target.textContent = t().copied;
    }
    else if (action === 'another') {
        name = '';
        saved = null;
        truncate(0);
        marks.clear();
        screen = 'intro';
        render();
        openMic();
    }
    else if (action === 'mic')
        await openMic();
    else if (action === 'script') {
        await loadScript();
        render();
    }
}
function onKey(e) {
    if (e.metaKey || e.ctrlKey || e.altKey)
        return;
    const target = e.target;
    const typing = target?.closest?.('input, select, textarea');
    const control = target?.closest?.('button, a, input, select, textarea, [role="radio"]');
    // A key held down repeats: one press is one action. Held, Space skipped the next sentences unmarked and R went back
    // through readings already made, dropping them; Enter on a focused button would press it again and again.
    if (e.repeat) {
        if (!typing && (e.key === 'Enter' || e.key === ' '))
            e.preventDefault();
        return;
    }
    if (e.key === 'Escape') {
        if (recording) {
            e.preventDefault();
            pause();
        }
        return;
    }
    if (typing || paused || hold)
        return;
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (screen === 'read') {
        if (key === 'r')
            act('again', document.body);
        else if (key === 's')
            act('skip', document.body);
        else if (key === ' ' && !control) {
            e.preventDefault(); // not a scroll
            act('next', document.body);
        }
        else
            return;
        e.preventDefault();
    }
    else if (screen === 'talk' && key === 'Enter' && !control) {
        e.preventDefault();
        act('finish', document.body);
    }
}
/** The language switch: a pair of radio buttons, ← and → move between them. */
function onLangKey(e) {
    const here = e.target?.closest?.('[data-lang]');
    if (!here || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key))
        return;
    e.preventDefault();
    setLang(here.dataset.lang === 'ro' ? 'en' : 'ro');
}
function setLang(next) {
    if (next === lang)
        return;
    lang = next;
    render();
    view().querySelector(`[data-lang="${next}"]`)?.focus();
}
/** /?calibrate: the calibration instead of the transcript; the header keeps the brand and the theme switch. */
export async function initCalibrate() {
    document.body.classList.add('calibrating');
    initTheme();
    const root = view();
    root.hidden = false;
    root.addEventListener('click', (e) => {
        const el = e.target.closest('[data-act], [data-lang]');
        if (!el || el.disabled)
            return;
        if (el.dataset.lang)
            setLang(el.dataset.lang);
        else
            act(el.dataset.act, el);
    });
    root.addEventListener('keydown', onLangKey);
    document.addEventListener('keydown', onKey);
    navigator.mediaDevices?.addEventListener('devicechange', async () => {
        if (screen !== 'intro')
            return;
        await refreshInputs();
        const field = ref('micField');
        if (field && document.activeElement !== field)
            render();
    });
    deviceId = savedMic();
    render();
    await loadScript();
    render();
    await openMic();
}
