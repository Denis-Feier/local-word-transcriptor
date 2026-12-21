// A speaker's calibration (#83): the page at /?calibrate (?mic=2: for Mic 2, its device chosen). Before you start (the
// name, the mic and a live check of it), 10 s of quiet, the script's sentences one at a time, then a minute of free
// talk. The page finds each sentence by the mic's level while it is read, so its marks are exact. Then the server
// analyses the recording (POST /calibrate, phase 2b), with its progress and Cancel, and the result says in plain words
// whether the room's settings suit the person or which settings suit them better. Saved as a profile under a name no
// other has (POST /calibrate/profile), it can go to the mic at once. The recording stays in the page and is gone after
// that, unless Keep sends it to the calibration folder (POST /calibrate/recording) for `npm run calibrate`. Nothing goes
// over the WebSocket, so no meeting session starts. Every string in Romanian (the default) and English; the design's
// boards (issue #83) show each screen in the four themes.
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
    stResult: 'Result',
    progressLabel: 'Calibration progress',
    pause: 'Pause',
    keySpace: 'Space',
    privacy: 'Recorded on this computer only, and deleted after the analysis unless you keep it.',
    micN: (n) => `Mic ${n}`,
    askedTitle: (n) => `Mic ${n} asked for`,
    askedIntro: (here) => `This window is set for ${here}, and nothing has been recorded yet.`,
    askedDone: (here) => `The calibration on ${here} is finished.`,
    askedBusy: (here, n) => `This window is calibrating ${here}. Finish here or close the window, then choose Calibrate Mic ${n}\u2026 again.`,
    switchMic: (n) => `Calibrate Mic ${n} instead`,
    stayMic: (here) => `Stay on ${here}`,
    gotIt: 'OK',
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
    switchedTitle: 'The room\u2019s model was changed',
    switchedText: 'The analysis writes the sentences out only with the model it started with, so it stopped. The recording is still here: analyse it again.',
    busyTitle: 'Stop the recording first',
    busyText: 'A meeting is being transcribed in the app. Stop it there, then press Try again. The recording is still here.',
    tooLongTitle: 'The recording is too long to save',
    tooLongText: (min) => `A calibration recording lasts at most ${min} minute${min === 1 ? '' : 's'}, and this one has reached that. Start again from the quiet part: the name and the mic stay.`,
    startAgain: 'Start again',
    otherTitle: 'Another calibration is being analysed',
    otherText: 'Wait for it to finish, then press Try again. The recording is still here.',
    failTitle: 'The analysis didn\u2019t finish',
    failText: (msg) => `Something went wrong: \u201c${msg}\u201d. The recording is still here, so nothing needs to be read again.`,
    modelTitle: 'The speech model stopped working',
    anCount: 'Analysis',
    anTitle: 'Analysing the recording',
    anLead: (name) => `Usually under a minute. ${name} can leave the mic now.`,
    an1: 'Measuring the room\u2019s noise and the voice',
    an2: (n) => `Trying ${n} ways of telling speech from quiet`,
    an3: 'Writing out the sentences with the best ones',
    an3n: (done, total) => `${done} of ${total} sentences`,
    an3none: 'Words are not written out: the counts alone choose',
    an4: 'Choosing the settings',
    anModel: (model) => `With ${model}, on this computer. Nothing is sent anywhere.`,
    anCloud: 'The model in use sends speech to the internet, and a calibration never does: words are not measured this time.',
    anNone: 'No speech model is ready on this computer: words are not measured this time.',
    cancTitle: 'Analysis cancelled',
    cancText: 'The recording is still here, so nothing needs to be read again.',
    analyseAgain: 'Analyse again',
    discard: 'Discard',
    calAgain: 'Calibrate again',
    resKicker: 'Result',
    ownTitle: (name) => `${name} gets personal settings`,
    ownLead: (name) => `With them, ${name} is heard better than with the room\u2019s settings:`,
    ownNote: (name) => `Only the mic ${name} sits at uses these settings. Everyone else keeps the room\u2019s.`,
    roomTitle: (name) => `The room\u2019s settings suit ${name}`,
    roomLeadAll: 'Every sentence was caught whole, and short replies like \u201cDa.\u201d were heard. Nothing needs to change.',
    roomLeadSome: (name) => `No other settings did better for ${name}, so nothing needs to change.`,
    rCut: 'Sentences cut in two',
    rCutWhy: (name, was, now) => `${name} pauses inside sentences, so a sentence now ends after a ${now} pause instead of ${was}.`,
    rMerged: 'Sentences run together',
    rMergedWhy: (was, now) => `A sentence now ends after a ${now} pause instead of ${was}, so two are no longer written as one.`,
    rShort: 'Short replies heard, like \u201cDa.\u201d',
    rShortWhyThr: (name) => `${name} speaks softly, so a quieter voice now counts as speech.`,
    rShortWhyMin: 'Shorter speech now counts, so a quick reply is kept.',
    rMissed: 'Sentences missed',
    rMissedWhy: 'A quieter voice now counts as speech.',
    rWer: 'Words written wrong',
    rWerWhy: 'Out of every 100 words read.',
    ofN: (a, n) => `${a} of ${n}`,
    fact1: 'sentences caught whole',
    fact2: 'short replies heard',
    fact3: 'words written wrong',
    fact3n: (n) => `${n} in 100`,
    wCloudTitle: 'Word accuracy wasn\u2019t measured',
    wCloudText: 'The model in use sends speech to the internet (ElevenLabs), and a calibration never does, so the result goes by the sentence counts alone. Pick a model on this computer to measure words too.',
    wNoneText: 'No speech model was ready on this computer, so the result goes by the sentence counts alone.',
    wQuietTitle: (db) => `The voice is only ${db} dB above the mic\u2019s background noise`,
    wQuietText: 'Move the mic closer, about a hand\u2019s width from the mouth, then calibrate again for a better result.',
    wFarTitle: (ns) => `Sentences ${ns} don\u2019t match what was read`,
    wFarOne: (n) => `Sentence ${n} doesn\u2019t match what was read`,
    wFarText: 'Someone may have spoken over them, or a line was skipped. Calibrate again for a better result.',
    wShortTitle: (n) => (n === 1 ? 'One short reply wasn\u2019t heard with any settings' : `${n} short replies weren\u2019t heard with any settings`),
    wShortText: 'Say them a little louder next time, or move the mic closer.',
    wPauseTitle: 'Some pauses may still cut a sentence',
    wPauseText: (name, p95) => `${name} pauses up to ${p95} inside a sentence: in a meeting a long pause may still end the line there.`,
    details: 'Details',
    hide: 'Hide details',
    dTitle: 'The numbers behind it',
    dCol1: 'Room\u2019s settings',
    dCol2: (name) => `${name}\u2019s settings`,
    dThr: 'Voice threshold',
    dPause: 'Pause that ends a sentence',
    dMin: 'Shortest speech',
    dCut: 'Sentences cut in two',
    dMerged: 'Sentences run together',
    dMissed: 'Sentences missed (short replies)',
    dFalse: 'Lines with no speech',
    dWer: 'Word error rate (WER)',
    dMeasured: (noise, above, wps, p95, tried, written, model) => `Noise ${noise} dBFS \u00b7 voice ${above} dB above it \u00b7 ${wps} words a second \u00b7 pauses inside a sentence: 95 % under ${p95} \u00b7 ${tried} settings tried${model ? `, ${written} written out with ${model}` : ''}.`,
    fProfile: 'Profile name',
    fProfileHint: 'Unique on this computer. A mic uses it from the button beside the mic.',
    useMic: (n) => `Use it on Mic ${n} now (each mic then has its own settings)`,
    fKeep: 'Keep the recording on this computer, to calibrate again later without reading again',
    saveProfile: 'Save profile',
    savingProfile: 'Saving\u2026',
    nameEmpty: 'The profile needs a name.',
    nameTaken: (name) => `A profile named \u201c${name}\u201d is already saved. Pick another name.`,
    nameLong: (n) => `A profile\u2019s name has at most ${n} characters.`,
    tooMany: 'At most 100 profiles can be saved. Delete one in Settings \u203a Profiles first.',
    notSaved: (msg) => `The profile wasn\u2019t saved: \u201c${msg}\u201d.`,
    keepFailed: (msg) => `The profile is saved, but the recording couldn\u2019t be kept: \u201c${msg}\u201d. It is still here: try again, or leave this screen to delete it.`,
    alsoOwn: (list) => `Each mic now has its own settings, so the profiles other mics were given before are back: ${list}.`,
    micUses: (n, name) => `Mic ${n} uses ${name}`,
    savedTitle: (name) => `Saved: ${name}`,
    savedMic: (n, name) => `Mic ${n} uses ${name} now, and each mic has its own settings (Settings \u203a Microphones).`,
    savedNoMic: (name) => `Give ${name} to a mic with the button beside the mic, or in Settings \u203a Microphones.`,
    savedDeleted: 'The recording was deleted.',
    doneText: 'The recording and the sentence timings were kept in the calibration folder. To analyse them on the command line, run this in the app\u2019s folder:',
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
    stResult: 'Rezultat',
    progressLabel: 'Progresul calibrării',
    pause: 'Pauză',
    keySpace: 'Spațiu',
    privacy: 'Înregistrarea rămâne doar pe acest calculator și se șterge după analiză, dacă nu o păstrați.',
    micN: (n) => `Microfonul ${n}`,
    askedTitle: (n) => `S-a cerut microfonul ${n}`,
    askedIntro: (here) => `Fereastra aceasta e pentru ${here} și încă nu s-a înregistrat nimic.`,
    askedDone: (here) => `Calibrarea pe ${here} s-a încheiat.`,
    askedBusy: (here, n) => `Fereastra aceasta calibrează ${here}. Terminați aici sau închideți fereastra, apoi alegeți din nou \u201eCalibrate Mic ${n}\u2026\u201d.`,
    switchMic: (n) => `Calibrați microfonul ${n}`,
    stayMic: (here) => `Rămâneți la ${here}`,
    gotIt: 'Bine',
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
    switchedTitle: 'Modelul sălii a fost schimbat',
    switchedText: 'Analiza transcrie propozițiile doar cu modelul cu care a început, așa că s-a oprit. Înregistrarea e încă aici: analizați-o din nou.',
    busyTitle: 'Opriți mai întâi înregistrarea',
    busyText: 'În aplicație se transcrie o ședință. Opriți-o acolo, apoi apăsați Încearcă din nou. Înregistrarea e încă aici.',
    tooLongTitle: 'Înregistrarea e prea lungă pentru a fi salvată',
    tooLongText: (min) => `O înregistrare de calibrare durează cel mult ${min === 1 ? 'un minut' : `${min} ${de(min)}minute`}, iar aceasta a ajuns la atât. Reîncepeți cu partea de liniște: numele și microfonul rămân.`,
    startAgain: 'Reîncepe',
    otherTitle: 'Se analizează altă calibrare',
    otherText: 'Așteptați să se termine, apoi apăsați Încearcă din nou. Înregistrarea e încă aici.',
    failTitle: 'Analiza nu s-a încheiat',
    failText: (msg) => `Ceva n-a mers: \u201e${msg}\u201d. Înregistrarea e încă aici, deci nu trebuie citit nimic din nou.`,
    modelTitle: 'Modelul de vorbire nu mai funcționează',
    anCount: 'Analiză',
    anTitle: 'Analizăm înregistrarea',
    anLead: (name) => `De obicei durează sub un minut. ${name} poate lăsa microfonul.`,
    an1: 'Măsurăm zgomotul sălii și vocea',
    an2: (n) => `Încercăm ${n} ${de(n)}setări de detectare a vorbirii`,
    an3: 'Transcriem propozițiile cu cele mai bune setări',
    an3n: (done, total) => `${done} din ${total} ${de(total)}propoziții`,
    an3none: 'Cuvintele nu se transcriu: alegerea se face doar după numărători',
    an4: 'Alegem setările',
    anModel: (model) => `Cu ${model}, pe acest calculator. Nu se trimite nimic nicăieri.`,
    anCloud: 'Modelul folosit trimite vorbirea pe internet, iar calibrarea nu o face niciodată: de data aceasta cuvintele nu se măsoară.',
    anNone: 'Niciun model de vorbire nu e gata pe acest calculator: de data aceasta cuvintele nu se măsoară.',
    cancTitle: 'Analiză anulată',
    cancText: 'Înregistrarea e încă aici, deci nu trebuie citit nimic din nou.',
    analyseAgain: 'Analizează din nou',
    discard: 'Renunță',
    calAgain: 'Calibrează din nou',
    resKicker: 'Rezultat',
    ownTitle: (name) => `${name} primește setări proprii`,
    ownLead: (name) => `Cu ele, ${name} se aude mai bine decât cu setările sălii:`,
    ownNote: (name) => `Doar microfonul la care stă ${name} folosește aceste setări. Ceilalți păstrează setările sălii.`,
    roomTitle: (name) => `Pentru ${name}, setările sălii sunt potrivite`,
    roomLeadAll: 'Fiecare propoziție a fost prinsă întreagă, iar răspunsurile scurte ca \u201eDa.\u201d s-au auzit. Nu trebuie schimbat nimic.',
    roomLeadSome: (name) => `Nicio altă setare nu a fost mai bună pentru ${name}, deci nu trebuie schimbat nimic.`,
    rCut: 'Propoziții tăiate în două',
    rCutWhy: (name, was, now) => `${name} face pauze în interiorul propozițiilor, așa că o propoziție se încheie acum după o pauză de ${now} în loc de ${was}.`,
    rMerged: 'Propoziții lipite',
    rMergedWhy: (was, now) => `O propoziție se încheie acum după o pauză de ${now} în loc de ${was}, așa că două nu mai sunt scrise ca una.`,
    rShort: 'Răspunsuri scurte auzite, ca \u201eDa.\u201d',
    rShortWhyThr: (name) => `${name} vorbește încet, așa că și o voce mai slabă contează acum ca vorbire.`,
    rShortWhyMin: 'Acum contează și vorbirea mai scurtă, așa că un răspuns rapid se păstrează.',
    rMissed: 'Propoziții pierdute',
    rMissedWhy: 'Și o voce mai slabă contează acum ca vorbire.',
    rWer: 'Cuvinte scrise greșit',
    rWerWhy: 'Din fiecare 100 de cuvinte citite.',
    ofN: (a, n) => `${a} din ${n}`,
    fact1: 'propoziții prinse întregi',
    fact2: 'răspunsuri scurte auzite',
    fact3: 'cuvinte scrise greșit',
    fact3n: (n) => `${n} din 100`,
    wCloudTitle: 'Precizia cuvintelor nu a fost măsurată',
    wCloudText: 'Modelul folosit trimite vorbirea pe internet (ElevenLabs), iar calibrarea nu o face niciodată, deci rezultatul se bazează doar pe numărarea propozițiilor. Alegeți un model de pe acest calculator ca să se măsoare și cuvintele.',
    wNoneText: 'Niciun model de vorbire nu era gata pe acest calculator, deci rezultatul se bazează doar pe numărarea propozițiilor.',
    wQuietTitle: (db) => `Vocea e doar cu ${db} dB peste zgomotul de fond al microfonului`,
    wQuietText: 'Apropiați microfonul, cam la o palmă de gură, apoi calibrați din nou pentru un rezultat mai bun.',
    wFarTitle: (ns) => `Propozițiile ${ns} nu se potrivesc cu ce s-a citit`,
    wFarOne: (n) => `Propoziția ${n} nu se potrivește cu ce s-a citit`,
    wFarText: 'Poate a vorbit cineva peste ele sau s-a sărit un rând. Calibrați din nou pentru un rezultat mai bun.',
    wShortTitle: (n) => (n === 1 ? 'Un răspuns scurt nu s-a auzit cu nicio setare' : `${n} ${de(n)}răspunsuri scurte nu s-au auzit cu nicio setare`),
    wShortText: 'Data viitoare spuneți-le puțin mai tare sau apropiați microfonul.',
    wPauseTitle: 'Unele pauze pot încă tăia o propoziție',
    wPauseText: (name, p95) => `${name} face pauze de până la ${p95} în interiorul unei propoziții: într-o ședință, o pauză lungă poate încă încheia rândul acolo.`,
    details: 'Detalii',
    hide: 'Ascunde detaliile',
    dTitle: 'Cifrele din spate',
    dCol1: 'Setările sălii',
    dCol2: () => 'Setări proprii',
    dThr: 'Pragul vocii',
    dPause: 'Pauza care încheie propoziția',
    dMin: 'Cea mai scurtă vorbire',
    dCut: 'Propoziții tăiate în două',
    dMerged: 'Propoziții lipite',
    dMissed: 'Propoziții pierdute (răspunsuri scurte)',
    dFalse: 'Rânduri fără vorbire',
    dWer: 'Rata erorilor de cuvinte (WER)',
    dMeasured: (noise, above, wps, p95, tried, written, model) => `Zgomot ${noise} dBFS \u00b7 vocea cu ${above} dB peste el \u00b7 ${wps} cuvinte pe secundă \u00b7 pauze în propoziție: 95 % sub ${p95} \u00b7 ${tried} ${de(tried)}setări încercate${model ? `, ${written} transcrise cu ${model}` : ''}.`,
    fProfile: 'Numele profilului',
    fProfileHint: 'Unic pe acest calculator. Un microfon îl folosește din butonul de lângă el.',
    useMic: (n) => `Folosește-l acum la microfonul ${n} (fiecare microfon are atunci setările lui)`,
    fKeep: 'Păstrează înregistrarea pe acest calculator, pentru o recalibrare fără o nouă citire',
    saveProfile: 'Salvează profilul',
    savingProfile: 'Se salvează\u2026',
    nameEmpty: 'Profilul are nevoie de un nume.',
    nameTaken: (name) => `Un profil numit \u201e${name}\u201d e deja salvat. Alegeți alt nume.`,
    nameLong: (n) => `Numele unui profil are cel mult ${n} ${de(n)}caractere.`,
    tooMany: 'Se pot salva cel mult 100 de profiluri. Ștergeți întâi unul din Setări \u203a Profiluri.',
    notSaved: (msg) => `Profilul nu a fost salvat: \u201e${msg}\u201d.`,
    keepFailed: (msg) => `Profilul e salvat, dar înregistrarea nu a putut fi păstrată: \u201e${msg}\u201d. E încă aici: încercați din nou sau ieșiți din acest ecran ca să o ștergeți.`,
    alsoOwn: (list) => `Fiecare microfon are acum setările lui, deci profilurile date înainte altor microfoane revin: ${list}.`,
    micUses: (n, name) => `microfonul ${n} folosește ${name}`,
    savedTitle: (name) => `Profil salvat: ${name}`,
    savedMic: (n, name) => `Microfonul ${n} folosește acum profilul ${name}, iar fiecare microfon are setările lui (Setări \u203a Microfoane).`,
    savedNoMic: (name) => `Dați profilul ${name} unui microfon din butonul de lângă microfon sau din Setări \u203a Microfoane.`,
    savedDeleted: 'Înregistrarea a fost ștearsă.',
    doneText: 'Înregistrarea și momentele propozițiilor au fost păstrate în dosarul de calibrare. Pentru analiza din linia de comandă, rulați în dosarul aplicației:',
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
// The mic slot this calibration is for (0-based): ?mic=2 from the main page's mic menu, else the slot of the device
// chosen, as the main page has its mics; null when the device is none of them.
let micSlot = null;
let micFromPage = false;
// The analysis (POST /calibrate): its request (aborted by Cancel), the model that writes out the sentences, how far
// each step is, and the result.
let analysis = null;
let work = { model: null, cloud: false, stages: {} };
let summary = null;
let detailsOpen = false;
// The result's save: the profile's name, whether it goes to the mic, whether the recording is kept, and the answer.
let profileName = '';
let useMic = true;
let keep = false;
let savingProfile = false;
let profileError = '';
let profileSaved = null;
/** Why the recording was not kept although Keep was ticked (the profile was saved): shown on the saved screen. */
let keepError = '';
/** The saved screen's Try again for the recording is under way. */
let keeping = false;
/**
 * Counts the results left (each resetResult): an answer that comes back after the person went on to another calibration
 * (Calibrate another person, or another mic, while Try again was waiting) is for a recording already left, and must not
 * mark the new one kept or drop it.
 */
let resultGen = 0;
/** Another mic the main page asked for while this window is open (its Calibrate Mic 3…, this one being Mic 2). */
let askedMic = null;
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
function banner(kind, title, text, buttons = '', note = '', name = 'banner') {
    const role = kind === 'bad' ? 'alert' : 'status';
    return `<div class="cal-banner is-${kind}" role="${role}" data-ref="${name}">${icon(kind === 'ok' ? 'check' : kind, `is-${kind === 'info' ? 'ok' : kind}`)}`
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
    const keys = ['stQuiet', 'stRead', ...(mixed ? ['stMixed'] : []), 'stTalk', 'stResult'];
    const index = { intro: -1, quiet: 0, read: pass === 'mixed' ? 2 : 1, talk: mixed ? 3 : 2, analysing: keys.length - 1, result: keys.length - 1, saved: keys.length }[screen];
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
    else if (screen === 'analysing')
        done = total - 1;
    else if (screen === 'result' || screen === 'saved')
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
/**
 * Another mic asked for by the main page: before anything is recorded this window can switch to it (the name kept),
 * and once a profile is saved too (as Calibrate another person, on that mic); in between it says to finish here first.
 * Opening the address anew would lose a calibration under way.
 */
function askedHtml() {
    if (askedMic === null)
        return '';
    const s = t();
    const here = micSlot === null ? micLabel() : s.micN(micSlot + 1);
    const offer = (text, stay) => banner('info', s.askedTitle(askedMic + 1), text, button('switchMic', s.switchMic(askedMic + 1), { cls: 'primary' }) + button('stayMic', stay), '', 'asked');
    if (screen === 'intro')
        return offer(s.askedIntro(here), s.stayMic(here));
    if (screen === 'saved')
        return offer(s.askedDone(here), s.gotIt);
    return banner('warn', s.askedTitle(askedMic + 1), s.askedBusy(here, askedMic + 1), button('stayMic', s.gotIt), '', 'asked');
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
        : `<div class="cal-who"><span>${esc(s.calibrating)}</span><strong data-ref="name">${esc(name)}</strong><span class="cal-mic" data-mic="${(micSlot ?? 0) + 1}" data-ref="who">${esc(micSlot === null ? micLabel() : `${s.micN(micSlot + 1)} \u00b7 ${micLabel()}`)}</span></div>`;
    const pauseButton = recordingStep ? button('pause', s.pause, { key: 'Esc', disabled: Boolean(paused) }) : '<span></span>';
    const pct = progress();
    root.innerHTML = `<div class="cal-top">${who}<ol class="cal-steps" aria-label="${esc(s.stepsLabel)}">${stepsHtml()}</ol>${pauseButton}</div>`
        + askedHtml()
        + `<div class="cal-progress" role="progressbar" aria-label="${esc(s.progressLabel)}" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100" data-ref="progress"><span style="width: ${pct}%"></span></div>`
        + `<div class="cal-stage" data-ref="stage">${stageHtml()}</div>${footHtml()}`
        + `<p class="cal-privacy">${icon('lock')}<span>${esc(s.privacy)}</span></p>`;
    if (screen === 'intro')
        wireIntro();
    if (screen === 'result')
        wireResult();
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
    if (screen === 'analysing')
        return analysingHtml();
    if (screen === 'result')
        return resultHtml();
    return savedHtml();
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
    if (screen === 'intro' || screen === 'analysing' || screen === 'result' || screen === 'saved' || paused || hold)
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
        if (!micFromPage)
            micSlot = slotOf(deviceId); // the mic the device is in the main page, if any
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
    analyse();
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
    resetResult();
    screen = 'intro';
    render();
    if (!capture)
        openMic();
}
/** No analysis running, no result, nothing saved: what a new calibration starts from (the profile's name stays). */
function resetResult() {
    resultGen++;
    const running = analysis;
    analysis = null; // its own catch then knows it was left
    running?.abort();
    summary = null;
    saved = null;
    profileSaved = null;
    profileError = '';
    keepError = '';
    keeping = false;
    detailsOpen = false;
    keep = false;
    hold = null;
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
/** The main page's mics, as it saves them: each slot's device id ('' for the system default). */
function pageMics() {
    try {
        const picks = JSON.parse(localStorage.getItem('mics'));
        return Array.isArray(picks) ? picks.map((p) => (typeof p?.id === 'string' ? p.id : '')) : [];
    }
    catch {
        return [];
    }
}
/** The main page's Mic 1, as the starting choice. */
const savedMic = () => pageMics()[0] ?? '';
/** The device the main page's mic slot holds; Mic 1's when it saved none for that slot (the intro's menu shows which). */
const deviceOfSlot = (slot) => pageMics()[slot] ?? savedMic();
/** The main page's mic slot that has this device (the system default is Mic 1 when nothing is saved), or null. */
function slotOf(id) {
    const mics = pageMics();
    if (!mics.length)
        return id === '' ? 0 : null;
    const at = mics.indexOf(id);
    return at >= 0 ? at : null;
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
const sortedMarks = () => [...marks.values()].sort((a, b) => a.start - b.start);
/** The recording and its marks, as POST /calibrate and POST /calibrate/recording take them. */
const recordingRequest = (signal = null) => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'X-Marks': JSON.stringify(sortedMarks()) },
    body: recordingBody(),
    signal,
});
/** Lines of JSON as they come (application/x-ndjson): `each` gets every whole line. */
async function readLines(res, each) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let rest = '';
    for (;;) {
        const { value, done } = await reader.read();
        if (done)
            break;
        rest += decoder.decode(value, { stream: true });
        const lines = rest.split('\n');
        rest = lines.pop();
        for (const l of lines)
            if (l.trim())
                each(JSON.parse(l));
    }
    if (rest.trim())
        each(JSON.parse(rest));
}
/**
 * The analysis (POST /calibrate): the waiting screen with each step's progress, Cancel (Esc) closing the request, then
 * the result. A refusal or a failure keeps the recording on the page, so Try again or Analyse again sends it again.
 */
async function analyse() {
    screen = 'analysing';
    hold = null;
    holdText = '';
    summary = null;
    detailsOpen = false;
    work = { model: null, cloud: false, stages: {} };
    started = false;
    if (script && now() > script.maxSec - LIMIT_MARGIN_SEC)
        return tooLong();
    render();
    ref('anTitle')?.focus();
    const query = mixed ? '?mixed=1' : '';
    const controller = new AbortController();
    analysis?.abort();
    analysis = controller;
    try {
        const res = await fetch(`/calibrate${query}`, recordingRequest(controller.signal));
        if (!res.ok) {
            const body = await res.json().catch(() => null);
            if (res.status === 409)
                hold = body?.error === 'analysing' ? 'other' : 'busy';
            else if (res.status === 413)
                hold = 'toolong'; // Try again would send the same recording, and be refused again
            else {
                hold = 'fail';
                holdText = body?.message || `HTTP ${res.status}`;
            }
        }
        else {
            await readLines(res, onLine);
            if (!summary && !hold) {
                hold = 'fail';
                holdText = 'HTTP 200, no result';
            }
        }
    }
    catch (err) {
        if (analysis !== controller)
            return; // a newer analysis, or the page moved on: its own render
        if (controller.signal.aborted)
            hold = 'cancelled';
        else {
            hold = 'fail';
            holdText = err?.message ?? String(err);
        }
    }
    if (analysis !== controller)
        return;
    analysis = null;
    if (summary && !hold) {
        screen = 'result';
        profileName ||= name;
        useMic = micSlot !== null;
        profileError = '';
        render();
        ref('resultTitle')?.focus();
    }
    else
        render();
}
let started = false;
function onLine(line) {
    if (line.type === 'start') {
        work.model = line.model;
        work.cloud = line.cloud;
        started = true;
        const note = ref('anModel');
        if (note)
            note.textContent = modelLine();
    }
    else if (line.type === 'progress') {
        work.stages[line.stage] = { done: line.done, total: line.total };
    }
    else if (line.type === 'result')
        summary = line.summary;
    else {
        hold = line.code === 'busy' ? 'busy' : line.code === 'model' ? 'model' : line.code === 'model-changed' ? 'switched' : 'fail';
        holdText = line.message;
    }
    updateWork();
}
const modelLine = () => (work.model ? t().anModel(work.model) : !started ? '' : work.cloud ? t().anCloud : t().anNone);
/** The waiting screen's four steps: each done, current or to come, and the sentences written out so far. */
function workSteps() {
    const s = t();
    const st = work.stages;
    const full = (x) => Boolean(x && x.done >= x.total);
    const words = Boolean(work.model) || !started;
    const replayed = full(st.replay);
    const written = !words ? replayed : Boolean(st.language) || (replayed && full(st.transcribe));
    const now1 = !full(st.detect) && !st.replay;
    const now2 = !now1 && !replayed;
    const now3 = replayed && !written;
    const tr = st.transcribe;
    return [
        { text: s.an1, state: now1 ? 'now' : 'done', sub: '', bar: -1 },
        { text: s.an2(st.replay?.total ?? 297), state: now1 ? '' : now2 ? 'now' : 'done', sub: '', bar: -1 },
        { text: words ? s.an3 : s.an3none, state: !replayed ? '' : now3 ? 'now' : 'done', sub: words && tr && tr.total ? s.an3n(tr.done, tr.total) : '', bar: words && tr && tr.total ? Math.round((100 * tr.done) / tr.total) : -1 },
        { text: s.an4, state: written ? 'now' : '', sub: '', bar: -1 },
    ];
}
function workHtml() {
    return workSteps().map((x, i) => `<li data-step="${i + 1}" class="${x.state}"${x.state === 'now' ? ' aria-current="step"' : ''}>`
        + `<span class="mark" aria-hidden="true">${x.state === 'done' ? icon('check') : ''}</span><span class="cal-work-text">${esc(x.text)}</span>`
        + `<span class="cal-work-sub" aria-hidden="true">${esc(x.sub)}</span>`
        + `<span class="cal-work-bar" role="progressbar" aria-label="${esc(x.text)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.max(0, x.bar)}"${x.bar < 0 ? ' hidden' : ''}><span style="width: ${Math.max(0, x.bar)}%"></span></span></li>`).join('');
}
/** The steps changed in place (not drawn again), so a screen reader hears a step that changes, not the whole list. */
function updateWork() {
    const list = ref('work');
    if (!list || screen !== 'analysing' || hold)
        return;
    workSteps().forEach((x, i) => {
        const li = list.querySelector(`[data-step="${i + 1}"]`);
        if (!li)
            return;
        if (li.className !== x.state) {
            li.className = x.state;
            li.toggleAttribute('aria-current', x.state === 'now');
            if (x.state === 'now')
                li.setAttribute('aria-current', 'step');
            li.querySelector('.mark').innerHTML = x.state === 'done' ? icon('check') : '';
        }
        const text = li.querySelector('.cal-work-text');
        if (text.textContent !== x.text)
            text.textContent = x.text;
        li.querySelector('.cal-work-sub').textContent = x.sub;
        const bar = li.querySelector('.cal-work-bar');
        bar.hidden = x.bar < 0;
        bar.setAttribute('aria-valuenow', String(Math.max(0, x.bar)));
        bar.firstElementChild.style.width = `${Math.max(0, x.bar)}%`;
    });
}
function analysingHtml() {
    const s = t();
    const again = (label) => button('analyse', label, { cls: 'primary' });
    if (hold === 'busy')
        return banner('warn', s.busyTitle, s.busyText, again(s.tryAgain) + button('stop', s.stopCal));
    if (hold === 'other')
        return banner('warn', s.otherTitle, s.otherText, again(s.tryAgain) + button('stop', s.stopCal));
    if (hold === 'switched')
        return banner('warn', s.switchedTitle, s.switchedText, again(s.analyseAgain) + button('stop', s.stopCal));
    if (hold === 'cancelled')
        return banner('info', s.cancTitle, s.cancText, again(s.analyseAgain) + button('discard', s.discard));
    if (hold === 'fail' || hold === 'model')
        return banner('bad', hold === 'model' ? s.modelTitle : s.failTitle, s.failText(holdText), again(s.analyseAgain) + button('stop', s.stopCal));
    return `<div class="cal-card"><p class="cal-count">${esc(s.anCount)}</p><h2 class="cal-title" tabindex="-1" data-ref="anTitle">${esc(s.anTitle)}</h2>`
        + `<p class="cal-hint">${esc(s.anLead(name))}</p><ol class="cal-work" aria-live="polite" data-ref="work">${workHtml()}</ol>`
        + `<p class="cal-hint" data-ref="anModel">${esc(modelLine())}</p>`
        + `<div class="cal-buttons cal-end">${button('cancelAnalysis', s.cancel, { key: 'Esc' })}</div></div>`;
}
/** A number as the language writes it: 0.7 in English, 0,7 in Romanian; a minus sign, not a hyphen. */
const num = (x, digits = 0) => x.toFixed(digits).replace('-', '\u2212').replace('.', lang === 'ro' ? ',' : '.');
const sec = (ms) => `${num(ms / 1000, 1)} s`;
const sentenceNumbers = (ids) => {
    const ns = ids.map((id) => id.replace(/^R/, ''));
    return ns.length > 1 ? `${ns.slice(0, -1).join(', ')} ${lang === 'ro' ? 'și' : 'and'} ${ns.at(-1)}` : ns[0] ?? '';
};
/** What the pick saves against the room's settings, each with its reason and before → after, in words. */
function reasons(r) {
    const s = t();
    const [c0, c1] = [r.counts.room, r.counts.pick];
    const [p0, p1] = [sec(r.room.silenceMs), sec(r.pick.silenceMs)];
    const out = [];
    if (c1.cut < c0.cut)
        out.push({ key: 'cut', what: s.rCut, why: r.pick.silenceMs > r.room.silenceMs ? s.rCutWhy(name, p0, p1) : '', change: `${c0.cut} \u2192 ${c1.cut}` });
    if (c1.merged < c0.merged)
        out.push({ key: 'merged', what: s.rMerged, why: r.pick.silenceMs < r.room.silenceMs ? s.rMergedWhy(p0, p1) : '', change: `${c0.merged} \u2192 ${c1.merged}` });
    if (r.shortRead && c1.missedShort < c0.missedShort) {
        const why = r.pick.vadThreshold < r.room.vadThreshold ? s.rShortWhyThr(name) : r.pick.minSpeechMs < r.room.minSpeechMs ? s.rShortWhyMin : '';
        out.push({ key: 'short', what: s.rShort, why, change: `${s.ofN(r.shortRead - c0.missedShort, r.shortRead)} \u2192 ${s.ofN(r.shortRead - c1.missedShort, r.shortRead)}` });
    }
    const [long0, long1] = [c0.missed - c0.missedShort, c1.missed - c1.missedShort];
    if (long1 < long0)
        out.push({ key: 'missed', what: s.rMissed, why: r.pick.vadThreshold < r.room.vadThreshold ? s.rMissedWhy : '', change: `${long0} \u2192 ${long1}` });
    if (r.wer.room !== null && r.wer.pick !== null && r.wer.room - r.wer.pick >= 0.005) {
        out.push({ key: 'wer', what: s.rWer, why: s.rWerWhy, change: `${Math.round(100 * r.wer.room)} \u2192 ${Math.round(100 * r.wer.pick)}` });
    }
    return out;
}
/** The result's notes: what was not measured, and what to do better next time. */
function notesHtml(r) {
    const s = t();
    const note = (kind, code, title, text) => `<div class="cal-banner is-${kind}" role="status" data-note="${code}">${icon(kind === 'info' ? 'check' : 'warn', `is-${kind === 'info' ? 'ok' : 'warn'}`)}<strong>${esc(title)}</strong><p>${esc(text)}</p></div>`;
    return r.findings.map((f) => {
        if (f.code === 'cloud-model')
            return note('info', f.code, s.wCloudTitle, s.wCloudText);
        if (f.code === 'no-model')
            return note('info', f.code, s.wCloudTitle, s.wNoneText);
        if (f.code === 'quiet-voice')
            return note('warn', f.code, s.wQuietTitle(f.db), s.wQuietText);
        if (f.code === 'far')
            return note('warn', f.code, f.ids.length > 1 ? s.wFarTitle(sentenceNumbers(f.ids)) : s.wFarOne(sentenceNumbers(f.ids)), s.wFarText);
        if (f.code === 'short-unheard')
            return note('warn', f.code, s.wShortTitle(f.n), s.wShortText);
        if (f.code === 'pause-under-own')
            return note('warn', f.code, s.wPauseTitle, s.wPauseText(name, sec(f.p95)));
        return '';
    }).join('');
}
function detailsHtml(r) {
    const s = t();
    const pct = (w) => (w === null ? '\u2013' : `${num(100 * w, 1)} %`);
    const missed = (c) => `${c.missed} (${c.missedShort})`;
    const rows = [
        [s.dThr, num(r.room.vadThreshold, 2), num(r.pick.vadThreshold, 2)],
        [s.dPause, sec(r.room.silenceMs), sec(r.pick.silenceMs)],
        [s.dMin, `${num(r.room.minSpeechMs / 1000, 2)} s`, `${num(r.pick.minSpeechMs / 1000, 2)} s`],
        [s.dCut, String(r.counts.room.cut), String(r.counts.pick.cut)],
        [s.dMerged, String(r.counts.room.merged), String(r.counts.pick.merged)],
        [s.dMissed, missed(r.counts.room), missed(r.counts.pick)],
        [s.dFalse, String(r.counts.room.falseSegments), String(r.counts.pick.falseSegments)],
        [s.dWer, pct(r.wer.room), pct(r.wer.pick)],
    ];
    const measured = s.dMeasured(num(r.levels.noiseDb), num(r.levels.speechAboveNoiseDb), num(r.wordsPerSecond, 1), sec(r.pauseP95Ms), r.tried, r.transcribed, r.model ? (work.model ?? r.model) : null);
    return `<div class="cal-details" data-ref="details"><p class="cal-label">${esc(s.dTitle)}</p><table class="cal-table"><thead><tr><th></th><th scope="col">${esc(s.dCol1)}</th><th scope="col">${esc(s.dCol2(name))}</th></tr></thead>`
        + `<tbody>${rows.map(([k, a, b]) => `<tr><th scope="row">${esc(k)}</th><td>${esc(a)}</td><td>${esc(b)}</td></tr>`).join('')}</tbody></table>`
        + `<p class="cal-hint">${esc(measured)}</p></div>`;
}
function resultHtml() {
    const s = t();
    const r = summary;
    let body;
    if (r.verdict === 'own') {
        const list = reasons(r).map((x) => `<li data-reason="${x.key}"><strong>${esc(x.what)}</strong>${x.why ? `<span class="cal-why">${esc(x.why)}</span>` : ''}<span class="cal-change">${esc(x.change)}</span></li>`).join('');
        body = `<h2 class="cal-title" tabindex="-1" data-ref="resultTitle">${esc(s.ownTitle(name))}</h2><p class="cal-lead">${esc(s.ownLead(name))}</p>`
            + `${list ? `<ul class="cal-reasons">${list}</ul>` : ''}<p class="cal-hint">${esc(s.ownNote(name))}</p>`;
    }
    else {
        const c = r.counts.room;
        const whole = Math.max(0, r.read - c.missed - c.cut - c.merged);
        const facts = [
            [`${whole} / ${r.read}`, s.fact1],
            ...(r.shortRead ? [[`${r.shortRead - c.missedShort} / ${r.shortRead}`, s.fact2]] : []),
            ...(r.wer.room !== null ? [[s.fact3n(Math.round(100 * r.wer.room)), s.fact3]] : []),
        ].map(([n, label]) => `<div><dt>${esc(n)}</dt><dd>${esc(label)}</dd></div>`).join('');
        const allGood = c.cut === 0 && c.merged === 0 && c.missed === 0;
        body = `<h2 class="cal-title" tabindex="-1" data-ref="resultTitle">${esc(s.roomTitle(name))}</h2><p class="cal-lead">${esc(allGood ? s.roomLeadAll : s.roomLeadSome(name))}</p>`
            + `<dl class="cal-facts">${facts}</dl>`;
    }
    const mic = micSlot !== null
        ? `<label class="check"><input type="checkbox" data-ref="useMicField"${useMic ? ' checked' : ''}> ${esc(s.useMic(micSlot + 1))}</label>` : '';
    const form = `<div class="cal-save"><label class="cal-field">${esc(s.fProfile)}<input type="text" data-ref="profileField" autocomplete="off" maxlength="60" value="${esc(profileName)}"`
        + `${profileError ? ' aria-invalid="true" aria-describedby="calProfileError"' : ''}><span class="hint">${esc(s.fProfileHint)}</span></label>`
        + `<p class="cal-error" id="calProfileError" role="alert" data-ref="profileError"${profileError ? '' : ' hidden'}>${esc(profileError)}</p>`
        + `${mic}<label class="check"><input type="checkbox" data-ref="keepField"${keep ? ' checked' : ''}> ${esc(s.fKeep)}</label></div>`;
    return `<div class="cal-card cal-result"><p class="cal-count">${esc(s.resKicker)}</p>${notesHtml(r)}${body}`
        + `<p><button type="button" class="link" data-act="details" aria-expanded="${detailsOpen}">${esc(detailsOpen ? s.hide : s.details)}</button></p>${detailsOpen ? detailsHtml(r) : ''}`
        + `${form}<div class="cal-buttons cal-between">${button('discard', s.discard)}<div class="cal-buttons">${button('calAgain', s.calAgain, { disabled: savingProfile })}`
        + `${button('saveProfile', savingProfile ? s.savingProfile : s.saveProfile, { cls: 'primary', disabled: savingProfile })}</div></div></div>`;
}
function wireResult() {
    const field = ref('profileField');
    field?.addEventListener('input', () => {
        profileName = field.value;
    });
    field?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.repeat) {
            e.preventDefault();
            saveProfile();
        }
    });
    const micBox = ref('useMicField');
    micBox?.addEventListener('change', () => (useMic = micBox.checked));
    const keepBox = ref('keepField');
    keepBox?.addEventListener('change', () => (keep = keepBox.checked));
}
/** The profile's refusal in the page's words. */
function refusalText(body, status, asked) {
    const s = t();
    if (body?.error === 'name-empty')
        return s.nameEmpty;
    if (body?.error === 'name-taken')
        return s.nameTaken(asked);
    if (body?.error === 'name-too-long')
        return s.nameLong(60);
    if (body?.error === 'too-many')
        return s.tooMany;
    return s.notSaved(body?.message || `HTTP ${status}`);
}
/**
 * Save as a profile (POST /calibrate/profile): the picked settings under the name typed, given to the mic when that box
 * is ticked; then, once the profile is saved, the recording into the calibration folder when Keep is ticked (so a
 * refused name keeps nothing, and Keep can still be unticked before the next try). A refusal (a name taken) stays on
 * the result, with the name field focused; once saved the recording is dropped from the page.
 */
async function saveProfile() {
    if (!summary || savingProfile)
        return;
    const s = t();
    const asked = profileName.trim();
    if (!asked) {
        profileError = s.nameEmpty;
        render();
        ref('profileField')?.focus();
        return;
    }
    const gen = resultGen;
    savingProfile = true;
    profileError = '';
    render();
    try {
        const r = summary;
        const settings = { ...r.pick };
        const res = await fetch('/calibrate/profile', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                name: asked,
                settings,
                mic: useMic && micSlot !== null ? micSlot : null,
                calibration: { at: r.at, mic: micSlot, noiseDb: r.levels.noiseDb, speechAboveNoiseDb: r.levels.speechAboveNoiseDb, verdict: r.verdict, model: r.model },
            }),
        });
        const body = await res.json().catch(() => null);
        // Calibrate again is off while saving, so the result stays the same; were it left, its answers change nothing here.
        const left = () => {
            if (gen === resultGen)
                return false;
            savingProfile = false;
            return true;
        };
        if (left())
            return;
        if (res.ok && body && 'id' in body) {
            profileSaved = body;
            if (keep && !saved) {
                const answer = await keepRecording();
                if (left())
                    return;
                saved = answer.kept;
                keepError = answer.error;
            }
            else
                keepError = '';
            screen = 'saved';
            // The recording leaves the page (kept only in the calibration folder, if Keep was ticked); one that could not be
            // kept stays until it is, or the person leaves this screen.
            if (!keepError)
                truncate(0);
        }
        else
            profileError = refusalText(body, res.status, asked);
    }
    catch (err) {
        profileError = s.notSaved(err?.message ?? String(err));
    }
    savingProfile = false;
    render();
    if (screen === 'saved')
        view().querySelector('[data-act="back"]')?.focus();
    else
        ref('profileField')?.focus();
}
/** POST /calibrate/recording (Keep) of the recording on the page now: where it was kept, else why not in the page's words. */
async function keepRecording() {
    const s = t();
    try {
        const query = new URLSearchParams();
        if (mixed)
            query.set('mixed', '1');
        if (name.trim())
            query.set('name', name.trim());
        const kept = await fetch(`/calibrate/recording?${query}`, recordingRequest());
        const answer = await kept.json().catch(() => null);
        if (kept.ok && answer && 'command' in answer)
            return { kept: answer, error: '' };
        return { kept: null, error: s.keepFailed((answer && 'message' in answer && answer.message) || `HTTP ${kept.status}`) };
    }
    catch (err) {
        return { kept: null, error: s.keepFailed(err?.message ?? String(err)) };
    }
}
/**
 * The saved screen's Try again, when the recording could not be kept. Calibrate another person (or another mic) stays
 * usable meanwhile: the answer then belongs to the recording left, so it changes nothing on the page.
 */
async function keepAgain() {
    if (keeping || !keepError)
        return;
    const gen = resultGen;
    keeping = true;
    render();
    const answer = await keepRecording();
    if (gen !== resultGen)
        return;
    keeping = false;
    saved = answer.kept;
    keepError = answer.error;
    if (!keepError)
        truncate(0);
    render();
    view().querySelector(keepError ? '[data-act="keepAgain"]' : '[data-act="back"]')?.focus();
}
function savedHtml() {
    const s = t();
    const p = profileSaved;
    const text = p.mic !== null ? s.savedMic(p.mic + 1, p.name) : s.savedNoMic(p.name);
    // The other mics in use whose profiles from before came back (each mic its own settings was turned on by this save).
    const inUse = pageMics().length;
    const back = (p.alsoOwn ?? []).filter((x) => !inUse || x.mic < inUse);
    const also = back.length ? `<p class="cal-hint" data-ref="alsoOwn">${esc(s.alsoOwn(back.map((x) => s.micUses(x.mic + 1, x.name)).join(', ')))}</p>` : '';
    const kept = saved
        ? `<p class="cal-hint">${esc(s.doneText)}</p><pre class="cal-code" data-ref="command">${esc(saved.command)}</pre>`
            + `<p class="cal-label">${esc(s.doneFiles)}</p><pre class="cal-code" data-ref="files">${esc(saved.wav)}\n${esc(saved.marks)}</pre>`
        : `<p class="cal-hint" data-ref="deleted"${keepError ? ' role="alert"' : ''}>${esc(keepError || s.savedDeleted)}</p>`
            + (keepError ? `<div class="cal-buttons">${button('keepAgain', s.tryAgain, { disabled: keeping })}</div>` : '');
    return `<div class="cal-card">${banner('ok', s.savedTitle(p.name), text)}${also}${kept}`
        + `<div class="cal-buttons cal-between">${saved ? button('copy', s.copy) : '<span></span>'}<div class="cal-buttons">${button('another', s.another)}${button('back', s.back, { cls: 'primary' })}</div></div></div>`;
}
/** Leaves the calibration: a window the main page opened closes; otherwise back to the main page (the desktop app's window closes then). */
function leave() {
    analysis?.abort();
    closeMic();
    if (window.opener)
        window.close();
    else
        location.href = '/';
}
// ---------- keys and buttons ----------
async function act(action, target) {
    if (action === 'cancel' || action === 'back' || action === 'discard')
        leave();
    else if (action === 'switchMic' && askedMic !== null && (screen === 'intro' || screen === 'saved')) {
        if (screen === 'saved') { // as Calibrate another person
            name = '';
            profileName = '';
            resetResult();
            truncate(0);
            marks.clear();
            screen = 'intro';
        }
        micSlot = askedMic;
        micFromPage = true;
        askedMic = null;
        deviceId = deviceOfSlot(micSlot);
        history.replaceState(null, '', `${location.pathname}?calibrate&mic=${micSlot + 1}`);
        render();
        await openMic();
        render();
    }
    else if (action === 'keepAgain')
        keepAgain();
    else if (action === 'stayMic') {
        askedMic = null;
        render();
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
    else if (action === 'analyse')
        analyse();
    else if (action === 'cancelAnalysis')
        analysis?.abort();
    else if (action === 'calAgain')
        stopCalibrating();
    else if (action === 'details') {
        detailsOpen = !detailsOpen;
        render();
    }
    else if (action === 'saveProfile')
        saveProfile();
    else if (action === 'copy' && saved) {
        await navigator.clipboard?.writeText(saved.command).catch(() => { });
        target.textContent = t().copied;
    }
    else if (action === 'another') {
        name = '';
        profileName = '';
        resetResult();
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
        else if (screen === 'analysing' && analysis && !hold) {
            e.preventDefault();
            analysis.abort(); // Cancel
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
    // The main page's Calibrate Mic N… while this window is open: it is brought to the front, and told which mic.
    window.addEventListener('message', (e) => {
        const data = e.data;
        if (e.origin !== location.origin || data?.type !== 'calibrate' || !Number.isInteger(data.mic))
            return;
        const mic = data.mic;
        if (mic < 0 || mic > 15)
            return;
        if (mic === micSlot) { // this window's own mic: a notice for another one is out of date
            if (askedMic !== null) {
                askedMic = null;
                render();
            }
            return;
        }
        askedMic = mic;
        render();
        // Where it can switch the choice is focused; while calibrating the notice is only said (a status), and Space stays
        // the reading's own: it would press the notice's button instead of ending the sentence.
        if (screen === 'intro' || screen === 'saved')
            ref('asked')?.querySelector('button')?.focus();
    });
    // ?mic=2: the main page's Mic 2 (its mic menu's "Calibrate Mic 2…"), with its device.
    const asked = Number(new URLSearchParams(location.search).get('mic'));
    if (Number.isInteger(asked) && asked >= 1 && asked <= 16) {
        micSlot = asked - 1;
        micFromPage = true;
        deviceId = deviceOfSlot(micSlot);
    }
    else {
        deviceId = savedMic();
        micSlot = slotOf(deviceId);
    }
    render();
    await loadScript();
    render();
    await openMic();
}
