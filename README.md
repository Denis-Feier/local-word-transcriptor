# Live Transcriber (Romanian)

Put the laptop on the table, press Start, and get Romanian text live as people talk.
Everything runs locally on the computer. No accounts, and no audio leaves the machine. The one exception is optional:
with your own ElevenLabs API key, a cloud model appears in the menu, and it sends the speech to ElevenLabs
(*ElevenLabs, in the cloud*, below).

## Desktop app (no technical setup)

For people who just want to use it, on a Mac with Apple Silicon or a Windows PC:

1. Download the installer from the **[latest release](https://github.com/Denis-Feier/local-word-transcriptor/releases/latest)**:
   `Live-Transcriber-…-mac-arm64.dmg` for Mac (M1 or newer, macOS 12+), `Live-Transcriber-…-windows-setup.exe`
   for Windows 10/11.
2. Mac: open the `.dmg` and drag *Live Transcriber* into Applications. Windows: run the installer.
3. Open Live Transcriber and press **Start**. The Mac asks once for permission to use the microphone.

Nothing else to install and nothing to download: the installer carries the Romanian model (NVIDIA Canary, so it is
~1.2 GB), the voice detector and, on Windows, the Microsoft Visual C++ runtime the speech engine needs. It works
offline from the first start. Other models in the menu are downloaded when you pick them.

Transcripts are saved in **Documents → Live Transcriber** (File → *Open transcripts folder*). The theme, the mics
and the projector's text size and sentences are remembered from one launch to the next: the app serves its page on
`http://127.0.0.1:41721`, and if another program holds that port it takes a free one and starts with the defaults
for that launch.

**User manual** for the people using the app (6 pages: every control and setting, a mic per person and each
person's own settings, and what to change for quiet, slow or fast speakers, noisy rooms and several mics): [English](docs/manual/Live-Transcriber-Manual-EN.pdf) ·
[Română](docs/manual/Live-Transcriber-Manual-RO.pdf). It is also in the app (Help → *User manual*) and on every
release.

The installers aren't signed with a developer certificate yet, so the system warns the first time: on a Mac, open
the app once, then System Settings → Privacy & Security → **Open Anyway** (macOS 14 and older: right-click the app →
**Open**); on Windows, **More info → Run anyway**. The Mac app is ad-hoc signed, which is what keeps macOS from
calling the download "damaged".

The desktop app runs the models that need no extra software: NVIDIA Canary (the default and most accurate, inside the
installer), TranscribePsy2 and the Parakeet family, plus ElevenLabs' cloud model once you add your API key (*ElevenLabs, in the cloud*, below). The Whisper models, the NeMo models (Jackrabbit, the UPB FastConformer) and Apple's dictation appear only in the developer setup
below, where whisper.cpp, Python and the Xcode command-line tools are installed.

**Building the installers:** `npm run dist:mac` on a Mac, `npm run dist:win` on Windows; the result is in
`dist/`. Each first runs `scripts/bundle.ts`, which puts what the installer carries in `bundle/`: the default model and
the voice detector (copied from `models/` after `npm run setup`, else downloaded) and, on Windows, the Visual C++
runtime (14.40 or newer, from Visual Studio's C++ tools or the installed Redistributable; `VC_RUNTIME_DIR` picks
another folder). Or let GitHub build both: Actions tab → *Desktop app* → **Run workflow**, or push a version tag
(`git tag v1.0.1 && git push origin v1.0.1`) to also publish them on the Releases page, with the download and
install steps from `.github/release-notes.md`. Bump `version` in `package.json` first; it is in the file names.
Then update the user manual, which the installers and the release include: in Claude Code, `/user-manual` checks
what changed for users since the last manual, rewrites what is needed, retakes the screenshots and rebuilds the
PDFs (by hand: edit `docs/manual/manual.*.html`, then `npm run manual`). `npm test` fails (`STATIC-05`) while the
manual is built for an older version.
Each build first runs `test/smoke.ts`, which transcribes a Romanian test clip with the speech engine on that
system, and after building runs `test/smoke.ts --app dist`, which runs the built app's own server and must transcribe
the clip with nothing downloaded (on Windows, with the app's own copy of the Visual C++ runtime). To try the app from source: `npm run app`.

## Quick start (developer setup)

There are two ways to run it from source. Both use the same `models/` and `transcripts/` folders.

**With Docker: nothing to install except Docker Desktop.**

```bash
docker compose up -d --build     # first time builds the image (~10 min); later just: docker compose up -d
docker compose down              # stop
```

Docker on a Mac cannot use the Apple GPU, so every model runs on the CPU (see *Docker or native?* below).
Download models from the page's **Model** menu, or all at once with `docker compose run --rm transcriber npm run setup -- --all`.

**Native: fastest, uses the GPU.** Needs Node 22.18 or newer (`brew install node`). The code is TypeScript that Node
runs as it is (type stripping is built in from 22.18 on), so there is no build step.

```bash
brew install whisper-cpp uv      # whisper.cpp for the Whisper models, uv for the NeMo models' Python
npm install
npm run setup                    # voice detector + the default model (Canary 1B v2, 1.1 GB)
npm start                        # or: PORT=3421 npm start
```

`npm run setup -- --all` downloads every model (~10 GB, plus ~1.4 GB of Python for the NeMo models).

Open **http://localhost:3000**, press **Start**, and allow the microphone.

The controls are one column, and the transcript is a sheet as high as the window beside it (under it in a narrow
window). Each control has one place: **Start**, **Projector** and **Settings** at the top, then a block per microphone,
then the options (model, speaker, noise suppression, save audio, steady live text). **Copy**, **Download .txt** and
**Clear** sit over the transcript. A microphone's block is its tile (its number, in its colour) with its menu, and under
them its level meter, its state and **Mute**; after the last one, **Add a microphone** offers the next, up to four.
Choosing another mic adds a block to the list; no button moves. If the list is longer than the window, the column
scrolls by itself under the three buttons, and the transcript stays where it is. While it records, **Stop** shows for
how long. **Settings** opens over the transcript, so the microphones and their meters stay in view while you move a
slider (over the projector, and in a narrow window, it is a panel at the right).

- Grey text with a cursor is the live guess while someone speaks. With **Steady live text** (on by default) a word
  shows only once two live guesses in a row agree on it (LocalAgreement-2), and a word once shown never changes, so the
  text does not jump around on a projector; words appear about one guess (~0.5 s) later. Untick it to see every guess
  as the model writes it. The same text goes to the page, the projector view and the caption windows.
- After a short pause (~0.7 s) the sentence is transcribed again in full and turns final.
- Final lines are saved as you go to `transcripts/<date-time>.txt`. **Clear** starts a new file. A recording that
  starts in the same second as another (a second tab, or the desktop app beside `npm start`) gets `<date-time>-2`,
  so two recordings never share a file. If the server restarts or the network drops mid-recording, the page carries on
  the same `.txt` (and WAVs) with the clock going on; reloading the page starts a new file, as the page starts empty.

## Themes

Four themes, one for the page, the projector view and the caption window: **Simple dark**, **Simple light**,
**SENS dark** and **SENS light**. They are one design in four sets of colours: square corners, outlined buttons in
Oswald capitals, section labels in JetBrains Mono, text in League Spartan, a header band with a rule under it, the
transcript on a sheet beside the controls. The
Simple themes have it in neutral greys with an orange accent and no logo; the SENS ones add the brand: the deep-green
header with the SENS logo, lime accents and the band under the projector's captions. Switch with one click on the four swatches in the header, beside the
status, or in the projector toolbar; with <kbd>T</kbd> in the projector view; or with the tiles at the top of
**Settings**. The choice is remembered in the browser. Until you choose one, the page follows the computer's
appearance: Simple dark or Simple light. The fonts and the logo come with the app (`public/fonts/`, `public/logo.svg`,
under the SIL Open Font License, `public/fonts/OFL-*.txt`), so the themes look the same offline.

## Projector captions and live settings

**Projector** (or the <kbd>P</kbd> key) turns the page into large captions for a projector: the last sentences
centred on screen, older ones dimmed, the sentence being spoken appearing live underneath. Move the mouse to show
the controls; they and the cursor hide again after a few seconds, so the audience sees only text.

| In the projector view | |
|---|---|
| <kbd>+</kbd> / <kbd>−</kbd> | text size |
| <kbd>L</kbd> | how many sentences are shown (1–5) |
| <kbd>T</kbd> | the next theme: Simple dark, Simple light, SENS dark, SENS light |
| <kbd>F</kbd> or double-click | full screen |
| <kbd>Esc</kbd> | back to the transcript |

The light in the bottom-left corner shows the microphone: grey off, green listening, orange someone speaking. In
the SENS themes it sits in the band below the captions (*LIVE CAPTIONS*, *POWERED BY* and the logo) instead. With one
mic the captions are in the theme's text colour; with two or more, each speaker's mic has its colour, a darker set in
the light themes.

**Projector as a second screen** (not mirrored): Settings → **Open caption window**, drag that window onto the
projector and press <kbd>F</kbd>. It shows only the captions and follows this window, which keeps all the controls
and settings out of the audience's sight.

**Settings** adjusts speech detection live, while someone is talking; changes apply immediately, are remembered,
and override the environment variables below until you press *Reset to defaults*:

| If… | Change |
|---|---|
| a quiet or distant speaker is missed | lower **Speech detection threshold** (e.g. 0.35) |
| background noise produces text | raise the threshold (e.g. 0.6–0.7) |
| sentences are cut while the speaker pauses or speaks slowly | longer **Pause that ends a sentence** (1.2–2 s or more) |
| coughs or chair noises turn into words | raise **Ignore sounds shorter than** |
| one long sentence fills the whole screen | shorter **Longest sentence** |
| with two mics, one person's words also appear under the other mic | lower **Mic separation** (e.g. 5 dB) |
| with two mics, someone talking over the other is lost | raise **Mic separation** (e.g. 12 dB) |

## Two microphones

Up to four microphones can be used at once. Pick the next one under **Add a microphone**, the slot after the last mic;
choosing **None** in a mic's menu takes it out again. It can be any microphone the computer sees (built-in, USB, jack,
Bluetooth, a wireless kit's receiver), and each mic is meant for one speaker. Every line then says which mic heard it,
in that mic's colour: Mic 1 blue, Mic 2 orange, Mic 3 green, Mic 4 purple, on the page (its tile, its meter and its
lines), in the projector view and as `Mic 1:` / `Mic 2:` in the saved transcript. Lines spoken at the same time are
marked ⇄.

- **Each mic also hears the other person**, just less clearly. The app keeps those words only on the mic that heard
  them best, so they don't show up twice: a sentence another mic heard clearly better is not transcribed, and if the
  same words still reach both mics, the less clear copy is dropped once both are transcribed. A few words of a
  sentence that reach the other mic never cancel the whole sentence.
- **Talking at the same time** works: each mic is transcribed separately, and both lines appear.
- **A mic that disconnects** (Bluetooth out of range, battery, cable) shows *not connected*. The other keeps
  recording, and it joins again on its own once it is back.
- **Two Bluetooth headsets on a Mac don't work together**: macOS takes sound from only one Bluetooth headset mic at a
  time, so the other sends silence (usually the one connected first). The page shows *no sound* on its meter and a
  warning. Connect one of them another way: many headsets come with a USB receiver (Logitech G435: the LIGHTSPEED
  receiver; Jabra Evolve 65: the Jabra Link 360 dongle), or use a USB or jack mic. A Bluetooth mic plus any
  non-Bluetooth mic works.
- With *Save audio* on, each mic gets its own WAV (`<stamp>-mic1.wav`, `<stamp>-mic2.wav`).
- `MAX_MICS` lowers the limit of 4 (`MAX_MICS=1` gives the page a single **Microphone** menu); four is the most.

### Each mic its own settings (profiles)

People differ: one speaks softly, another pauses in the middle of a sentence. By default every mic uses the room's
settings (Settings → **Speech detection**) and the model chosen in **Options**. Under Settings → **Microphones**, pick
**Each mic its own** to give each mic a *profile* instead: a named set of the four speech-detection settings
(threshold, pause, shortest speech, longest sentence) and a model. Live text refresh and mic separation stay the room's.

- **Settings → Profiles** lists the profiles saved on this computer. **New profile** starts from the room's settings:
  give it a name (unique: "Ana" and "ana" are the same name), move the sliders, pick a model or keep the room's, and
  save. **Edit** renames it or changes it, and the mics that use it follow at once; **Delete** asks on the card first,
  and its mics go back to the room's settings.
- **Giving a mic a profile:** with *each mic its own*, every mic has a square button after its device menu. It opens
  the mic's menu: the room's settings, every profile, *Calibrate Mic N…* (below), and *New profile for Mic N…*, which
  gives the new profile to that mic once it is saved. The line under the mic says which profile and model it uses, and
  *loading…* or *downloading 40%* while that model is not ready. Settings → Microphones has the same choice as a menu
  per mic.
- **A model per mic:** each model a profile names is loaded once, shared by the mics that use it, and unloaded when no
  mic uses it any more. With more than one model loaded the page warns that they share the computer (or may not fit
  in its memory). A profile can name a model that is not downloaded yet: saving it starts the download. If a mic's
  profile uses ElevenLabs, the footer says which mics send their speech to the internet (or that every mic does); the
  other mics stay local.
- **A profile from a calibration:** *Calibrate Mic N…* in a mic's menu, or **Calibrate a person…** in Settings →
  Profiles, opens the calibration (next section): the person reads for about 3 minutes, the app works out which
  settings hear them best, and the result is saved as a profile under a name of your choice, given to that mic at
  once if you like. Its card says when it was calibrated and on which mic.
- A profile follows its device: take out Mic 2 and Mic 3 becomes Mic 2 with its own profile.
- **Same settings for all mics** brings back the room's settings on every mic, as before; the profiles and which mic
  had which are kept for the next time. Profiles are saved in `profiles.json` (`PROFILES_FILE`), never in the
  transcripts or in git.

## A speaker in the room

If the audience needs to hear the people talking, for example through a karaoke or PA speaker, pick that speaker
under **Speaker**. The app plays the mics on it and keeps transcribing as before. Any output the computer sees
works: its own speakers, a jack or USB speaker, a Bluetooth speaker, or a projector's HDMI sound. Connect or pair the
speaker first.

- **On and off:** choosing a speaker turns it on at once, even before **Start**, so you can do a sound check; the
  level meters move too. **None** turns it off. Start and Stop don't affect it. The app always opens with *None*, so it never starts
  howling by surprise. **Volume** is remembered.
- **Use a cable or USB speaker rather than Bluetooth** if the person talking can hear it. Bluetooth speakers play
  about 0.2 s late. The talker hears that delay as an echo, which can make them stumble. A cable or USB speaker plays
  at once.
- **Howling (feedback)** happens when a mic picks up the speaker. Put the speaker in front of the mics, facing away
  from them towards the audience, and turn **Volume** down if it starts. The laptop's own speakers almost always howl
  with its built-in mic.
- **With two mics**, the speaker also plays each person's voice near the other mic. Keep it away from both mics, or
  some lines may appear under the wrong mic.
- **A Bluetooth speaker with its own microphone** (many karaoke speakers have one): under Mic 1 and Mic 2, choose
  your real mics instead of *System default*. Otherwise the Mac may record from the speaker's microphone, which
  switches the speaker to call quality and makes both the sound and the text worse.
- **A speaker that disconnects** shows *not connected* and goes silent. The sound does not move to the laptop's
  speakers. It plays again once the speaker is back.
- Picking a particular speaker works in the desktop app, Chrome and Edge. In Safari and Firefox the only choice is
  *System default*.

## Docker or native?

Docker on macOS runs a Linux virtual machine that can't reach the Apple GPU, so inside Docker every model
runs on the CPU. Measured per sentence on this M5:

| Model | Native | Docker | Live use in Docker |
|---|---|---|---|
| NVIDIA Canary 1B v2 | ~0.15 s (GPU) | 0.2–0.6 s | yes |
| Jackrabbit 110M Romanian | 0.3–0.45 s (measured on the CPU, before it moved to the GPU) | 0.2–0.45 s | yes, same speed |
| Parakeet models | ~0.1–0.15 s | 0.2–0.6 s | yes |
| Whisper large-v3 / turbo / BuzzASR | 0.5–1.5 s (GPU) | ~6.5 s | no: marked "slow in Docker" in the menu |

Transcripts are identical either way. Docker is the no-setup option; native is the fast option and the only
way to use the large Whisper models live.

Docker notes:
- Docker Desktop gives its VM 8 GB of memory by default, enough for one model at a time (Jackrabbit with its
  language model needs ~5 GB). Raise it in Docker Desktop → Settings → Resources if a model fails to load.
- The image (~3.4 GB) contains Node, whisper.cpp built for the CPU, and Python with PyTorch and NeMo. Models are
  not in the image; they live in `models/` on the Mac and are mounted in.
- The page is published on `127.0.0.1` only, so other computers on the network can't open it.
- Run tools inside the container the same way, e.g.
  `docker compose run --rm transcriber npm run benchmark -- --name fleurs-ro-docker`.

## Models

Pick a model from the **Model** menu. Models that aren't downloaded yet show their download size; choosing one downloads it with progress and switches to it when ready. The choice is remembered across restarts.

The menu has two groups, from the one-hour benchmark run on this M5 (`benchmarks/runs/2026-11-02_20-09_mac-m5/report.md`: every model on
the same 100 FLEURS Romanian clips, through the app itself; the ranking rules are in [#28](https://github.com/Denis-Feier/local-word-transcriptor/issues/28)):

| | Model | WER measured here¹ (with / without diacritics) | Published² | Speed¹ | Live text rewrites¹ | WER in noise¹ | Invents on silence¹ | On disk | Runs on |
|---|---|---|---|---|---|---|---|---|---|
| **Recommended** | **NVIDIA Canary 1B v2** (default) | **6.0 % / 5.6 %** | 6.6 % | 55× | 0.28 | 20 % | 0 / 4 | 1.1 GB | GPU, transcribe.cpp |
| **Recommended** | TranscribePsy2 0.6B (Tether)¹⁰ | 9.2 % / 8.8 % | none | 90× | 0.28 | 20 % | 0 / 4 | 740 MB (2.6 GB download) | GPU, transcribe.cpp |
| Other | Jackrabbit 110M Romanian (Surogate): steadiest live text and best in noise, but non-commercial and needs Python | 7.8 % / 7.6 % | 5.7 % | 25× | 0.09 | 12 % | 0 / 4 | 2.5 GB | GPU (MPS), Python/NeMo |
| Other | Whisper large-v3: too slow for live text (a refresh every ~3 s) | 9.1 % / 8.5 % | 8.2 % | 7× | 0.13 | 24 % | 0 / 4 | 1.1 GB | GPU, whisper.cpp |
| Other | Parakeet Ultra 0.6B: fast, but TranscribePsy2 is more accurate | 10.0 % / 9.7 % | 9–10 % | 72× | 0.39 | 27 % | 0 / 4 | 740 MB | GPU, transcribe.cpp |
| Other | Orukeet 0.6B: as good as Parakeet Ultra, CC-BY-SA | 10.2 % / 9.9 % | 9.3 % | 76× | 0.28 | 31 % | 0 / 4 | 740 MB | GPU, transcribe.cpp |
| Other | NVIDIA Nemotron unified 0.6B⁸: as good as Parakeet Ultra with steadier live text, but needs Python and loads in ~11 s | 10.2 % / 9.9 % | 9.4 % (3 sets) | 48× | 0.35 | 28 % | 0 / 4 | 2.5 GB | GPU (MPS), Python/NeMo |
| Other | FastConformer Romanian 114M (UPB NLP)⁶: lowercase, no punctuation, Python, no license | 11.3 % / 11.0 % | none | 93× | 0.30 | 21 % | 0 / 4 | 454 MB | GPU (MPS), Python/NeMo |
| Other | Parakeet Redux (Moondream)⁸: CPU only, 2.7 GB of memory; Parakeet Ultra is better | 11.4 % / 11.0 % | 10.3 % | 37× on the CPU | 0.40 | 23 % | 0 / 4 | 2.5 GB | CPU, sherpa-onnx |
| Other | Whisper large-v3 Romanian (BuzzASR)³: slowest | 11.7 % / 11.4 % | 9.8 % | 4× | 0.05 | 22 % | 1 / 4 | 1.7 GB | GPU, whisper.cpp |
| Other | Whisper large-v3 turbo: drops diacritics | 11.9 % / 9.2 % | 8–11 % | 17× | 0.29 | 29 % | 1 / 4 | 874 MB | GPU, whisper.cpp |
| Other | NVIDIA Parakeet TDT 0.6B v3: Parakeet Ultra is its better retrain | 12.1 % / 11.7 % | 12.4 % | 86× | 0.41 | 33 % | 0 / 4 | 740 MB | GPU, transcribe.cpp |
| Other | Parakeet Romanian 110M (Politehnica)⁴: fastest, lowercase, no punctuation | 12.6 % / 11.9 % | 10.6 % | 216× | 0.31 | 18 % | 0 / 4 | 135 MB | GPU, transcribe.cpp |
| Other | Apple on-device dictation (macOS 26)⁵: collapses in noise, no punctuation | 16.7 % / 16.4 % | none | 62× | 0.04 | 53 % | 1 / 4 | kept by macOS | Mac only, Apple's Speech framework |
| Other | Whisper small Romanian (readerbench)³: invents text on silence, fails on long sentences | 19.4 % / 19.1 % | 10.9 % | 26× | 0.31 | 50 % | 4 / 4 | 260 MB | GPU, whisper.cpp |
| Other | Qwen3-ASR 1.7B (Alibaba)⁹: ~6× slower than Canary, invents text on silence | 20.4 % / 18.1 % | 20.5 % (transcribe.cpp) | 9× | 0.22 | 51 % | 4 / 4 | 2.2 GB | GPU, transcribe.cpp |
| Other | Qwen3-ASR 0.6B (Alibaba)⁹: least accurate, invents text on silence | 37.3 % / 34.9 % | 40.7 % (transcribe.cpp) | 20× | 0.44 | 64 % | 3 / 4 | 850 MB | GPU, transcribe.cpp |
| Other | ElevenLabs Scribe v2 Realtime (cloud)⁷: costs money, the audio leaves | not measured | ≤ 5 % (ElevenLabs' group) | ~150 ms per sentence (ElevenLabs) | — | — | — | nothing | ElevenLabs' servers, over the internet |

¹ Measured on this M5 on 2026-11-02 with `npm run benchmark:suite` (one hour, open audio): WER = word error rate on 100 FLEURS Romanian clips (read, close-mic speech; lower is better; the 883-clip numbers in `benchmarks/results/fleurs-ro.md` agree within a point). Speed = seconds of audio per second of compute on the GPU. Live text rewrites = words shown as live text and then taken back, per word of the final line, with Steady live text on (0 = never; raw guesses rewrite 5–10× more). Noise = WER (diacritics ignored) with white noise at 10 dB SNR. Silence = of 4 inputs with no speech, how many got invented text. A room with several speakers will score worse for every model.
² FLEURS Romanian as published: Canary, Whisper large-v3 and Parakeet v3 from NVIDIA's paper (arXiv 2509.14128, Table 11); the others from their authors or the Handy benchmarks.
³ Hugging Face Whisper fine-tunes with no ready-made whisper.cpp version. The app downloads the original weights, converts them to whisper.cpp's format with `lib/convert-whisper.ts` (a JavaScript port of whisper.cpp's converter, no Python needed), quantizes them to q8_0 with `whisper-quantize`, and keeps only the result. BuzzASR downloads 3.1 GB, readerbench 967 MB. The readerbench model runs without the previous-text context, which made it invent words.
⁴ Outputs lowercase text without punctuation (that is how it was trained), but its words are very accurate and it is by far the fastest.
⁵ Apple's own recognizer (the macOS 26 `DictationTranscriber`), fully on the Mac; macOS downloads and keeps the Romanian model itself. Not the default and not recommended for Romanian: on FLEURS Romanian (883 sentences, `npm run benchmark`) it scored 17.6 % WER against 6.6 % for Canary, because it leaves words out and adds no punctuation (Apple's newer `SpeechTranscriber` has no Romanian). The menu offers it on macOS 26 or later, from source with the Xcode command-line tools: choosing it, or `npm run setup -- apple-dictation`, compiles a small Swift helper (`native/apple-speech/`, ~11 s). The desktop app does not ship the helper.
⁶ `upb-nlp/ro-fast-conformer`, a NeMo FastConformer fine-tuned on Romanian (MDPI Applied Sciences 16(4):1928). The authors report 3.0 % WER on their own test sets, but no FLEURS score; on FLEURS Romanian (883 sentences, `npm run benchmark`) it scored 11.6 % here, about the same as Parakeet Romanian 110M, against 6.6 % for Canary. Some of that is numbers written as words ("o sută" for "100"): without the sentences that have digits, 8.0 % against Canary's 6.2 %. Like Parakeet Romanian 110M it writes lowercase without punctuation. Its RNNT decoder is used; its CTC head scored 13.7 %. Needs Python (installed with it, like Jackrabbit), so the desktop app does not offer it.
⁷ The only model that sends audio off the computer, and only offered when you add your own API key. See *ElevenLabs, in the cloud*.
⁸ Added in November 2026 ([#60](https://github.com/Denis-Feier/local-word-transcriptor/issues/60)) and measured on 2026-11-08 with the same suite and clips (`benchmarks/runs/2026-11-08_17-28_mac-m5/report.md`; Canary and Parakeet Ultra, run again beside them, scored exactly as on 11-02). **Nemotron unified 0.6B** (`nvidia/nemotron-labs-unified-asr-0.6b`) is NVIDIA's one checkpoint for offline and streaming recognition in 25 languages; the app runs it offline and tells it the audio is Romanian (NeMo's `target_lang="ro"`). NVIDIA's 9.4 % is averaged over FLEURS, Common Voice and MLS. It matches Parakeet Ultra's accuracy and shows more of each sentence in steady live text (88 % against 79 %), but it needs Python, like Jackrabbit, and takes ~11 s to load. **Parakeet Redux** (`moondream/parakeet-redux`) is Parakeet TDT v3 compressed to 1.58 bits; the app uses its fp32 sherpa-onnx export (`csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-redux`), which stores the weights unpacked, so it is as big as Parakeet v3 in fp32 and takes ~2.7 GB of memory (the int8 export is much less accurate). sherpa-onnx runs it on the CPU, in a process of its own, so its memory goes back as soon as another model is picked ([#102](https://github.com/Denis-Feier/local-word-transcriptor/issues/102)); in heavy noise it holds up better than Parakeet Ultra (23 % against 27 %).
⁹ Added in December 2026 and measured on 2026-12-18 with the same suite and clips (`benchmarks/runs/2026-12-18_15-50_mac-m5/report.md`; Canary and Parakeet Ultra, run again beside them, scored the same WER as on 11-02). They come last in Other: the 1.7B makes 3× Canary's errors and is ~6× slower (a final line ~1.3 s after a pause), and both invent text on silence (the 1.7B wrote a 20-word sentence over 10 s of nothing). Alibaba's **Qwen3-ASR** (`Qwen/Qwen3-ASR-1.7B` and `Qwen/Qwen3-ASR-0.6B`, Apache-2.0) is an audio encoder feeding a Qwen3 language model that writes the transcript, in 30 languages. The app runs transcribe.cpp's Q8_0 conversions (`handy-computer/Qwen3-ASR-1.7B-gguf` and `-0.6B-gguf`) inside the app, on the GPU, like Canary, and tells them the audio is Romanian. The published column is transcribe.cpp's own FLEURS Romanian test of those files: 20.5 % for the 1.7B and 40.7 % for the 0.6B, against 6.6 % for Canary. They get no previous-text context: it would go into their instructions, and transcribe.cpp notes that the 0.6B tends to copy that text into its output.
¹⁰ Added in December 2026 ([#113](https://github.com/Denis-Feier/local-word-transcriptor/issues/113)) and measured on 2026-12-23 with the same suite and clips (`benchmarks/runs/2026-12-23_16-55_mac-m5/report.md`; Canary and Parakeet Ultra, run again beside it, scored the same WER as on 11-02). Tether's **TranscribePsy2 0.6B** (`qvac/TranscribePsy2-0.6B`, Apache-2.0; its base model, NVIDIA's Parakeet TDT 0.6B v3, CC-BY-4.0) is a fine-tune of Parakeet TDT v3 for the same 25 languages. It replaces Parakeet Ultra as the recommended second model: measured side by side, it is more accurate (WER 9.2 % against 10.0 %), better in noise (20 % against 27 %) and rewrites its live text less (0.28 against 0.39, Canary's level), at about the same speed (90× against 97×, 107 ms a sentence), and with another person talking 10 dB under the speaker it also beats Canary (9.7 % against 12.4 %, measured through NeMo on #75's clips). Numbers written as words cost it the most ("patru sute trei" for 403): without the sentences that have digits it scores 7.9 %. Tether's own GGUF files are for their engine and transcribe.cpp cannot read them, so the app downloads the 2.6 GB checkpoint, checks it and converts it once into transcribe.cpp's format (`lib/convert-parakeet.ts`, a JavaScript port of transcribe.cpp's converter, no Python), keeping only the 740 MB result.

### ElevenLabs, in the cloud

ElevenLabs' realtime speech-to-text (Scribe v2 Realtime, `scribe_v2_realtime`) can be picked like any other model.
It is never the default, and it is offered only when there is an ElevenLabs API key:

1. Create a key at [elevenlabs.io](https://elevenlabs.io/app/settings/api-keys) (access to *Speech to Text* is enough).
2. From source: `cp .env.example .env.local`, then put the key after `ELEVENLABS_API_KEY=`. Git ignores `.env.local`.
   Desktop app: create `.env.local` with that line in the app's data folder (Mac:
   `~/Library/Application Support/Live Transcriber/`, Windows: `%APPDATA%\Live Transcriber\`).
   A real `ELEVENLABS_API_KEY` environment variable works too.
3. Restart. *ElevenLabs Scribe v2 Realtime (cloud)* is now in the **Model** menu. Choosing it checks the key at once
   (a wrong key turns the status red and says so).

What to know before using it:

- **The speech leaves the computer.** Each sentence goes to ElevenLabs over an encrypted connection; the page's footer
  turns amber while this model is picked. ElevenLabs keeps request history by default (its zero-retention mode is for
  enterprise accounts). Use a local model for anything that must stay on the computer.
- **It costs money.** ElevenLabs bills each second of audio it receives: $0.39 an hour of audio for Scribe v2 Realtime
  (November 2026). Only speech is sent: the app's own voice detector decides when someone is talking, and silence,
  coughs and the pause after a sentence are not sent.
- **How it works.** Each sentence gets its own realtime connection, opened when someone starts talking. The audio
  streams while they speak, the grey live text is ElevenLabs' own, and when the pause ends the sentence the app asks for
  the final text (about 150 ms, plus the network). The end of the transcript so far goes with each sentence as context.
  With two mics each mic streams on its own, and the mic separation works as with the local models.
- **Network trouble.** A sentence whose connection fails is sent once more, whole; if that fails too, the page shows
  ElevenLabs' reason (no credits left, wrong key, no internet) and the next sentence tries again. Tick **Save audio** if
  you might want to transcribe a meeting again later with a local model.
- **Not measured here.** ElevenLabs puts Romanian in its best group (≤ 5 % WER); `npm run benchmark` and
  `npm run compare` leave it out unless you name it (`--models elevenlabs-scribe-v2`), because that sends the audio and
  bills for it. The tests use a stand-in server and never reach ElevenLabs.
- Another region (data residency): `ELEVENLABS_BASE_URL=https://api.eu.residency.elevenlabs.io` (or `api.us`,
  `api.in.residency`, `api.sg.residency`).

### Where models come from and where they live

Everything is stored in the project's `models/` folder (ignored by git; about 15 GB with every model). Files are downloaded from public links, with no account or token:

| Model | Source | Stored as |
|---|---|---|
| Canary 1B v2 | Hugging Face `handy-computer/canary-1b-v2-gguf` | `models/canary-1b-v2-Q8_0.gguf` |
| Whisper large-v3 turbo / large-v3 | Hugging Face `ggerganov/whisper.cpp` | `models/ggml-large-v3-turbo-q8_0.bin`, `models/ggml-large-v3-q5_0.bin` |
| Whisper large-v3 Romanian | Hugging Face `BuzzASR/romanian`, converted | `models/ggml-large-v3-ro-buzzasr-q8_0.bin` |
| Whisper small Romanian | Hugging Face `readerbench/whisper-ro`, converted | `models/ggml-small-ro-readerbench-q8_0.bin` |
| Orukeet | Hugging Face `oruk/orukeet` | `models/orukeet-transcribe-cpp-Q8_0.gguf` |
| Parakeet Ultra | Hugging Face `handy-computer/parakeet-ultra-gguf` | `models/parakeet-ultra-Q8_0.gguf` |
| TranscribePsy2 0.6B | Hugging Face `qvac/TranscribePsy2-0.6B` (the `.nemo`, at a fixed revision), converted | `models/transcribepsy2-0.6b-Q8_0.gguf` |
| Parakeet Romanian 110M | Hugging Face `jonah1024/Sped_ParakeetRomanian_110M_TDT-CTC_gguf` | `models/Sped_ParakeetRomanian_110M_TDT-CTC-Q8_0.gguf` |
| FastConformer Romanian 114M | Hugging Face `upb-nlp/ro-fast-conformer` | `models/ro-fast-conformer/` |
| Nemotron unified 0.6B | Hugging Face `nvidia/nemotron-labs-unified-asr-0.6b` | `models/nemotron-unified-0.6b/` |
| Parakeet Redux | Hugging Face `csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-redux` (fp32) | `models/parakeet-redux/` |
| Qwen3-ASR 1.7B / 0.6B | Hugging Face `handy-computer/Qwen3-ASR-1.7B-gguf`, `handy-computer/Qwen3-ASR-0.6B-gguf` | `models/Qwen3-ASR-1.7B-Q8_0.gguf`, `models/Qwen3-ASR-0.6B-Q8_0.gguf` |
| Parakeet TDT v3 | Hugging Face `handy-computer/parakeet-tdt-0.6b-v3-gguf` | `models/parakeet-tdt-0.6b-v3-Q8_0.gguf` (the older CPU build in `models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/` is no longer used and can be deleted) |
| Apple on-device dictation | built on this Mac from `native/apple-speech/` (nothing downloaded); macOS keeps the language model | `models/apple-speech-server` |
| ElevenLabs Scribe v2 Realtime | ElevenLabs' servers, with your API key (nothing downloaded) | nothing; the key in `.env.local` |
| Silero voice detector | GitHub release of `k2-fsa/sherpa-onnx` | `models/silero_vad.onnx` |

Each model is downloaded once and then used from disk; nothing is fetched while transcribing, so the app works offline. To remove a model, delete its file or folder; the menu then offers it for download again. Download from the command line with `npm run setup -- <id>`, all at once with `npm run setup -- --all`, and see the list with `npm run setup -- --list`.

Licenses: Whisper, BuzzASR: MIT. readerbench, Parakeet Romanian 110M, Qwen3-ASR, TranscribePsy2 (its base model CC-BY-4.0): Apache-2.0. Canary, Parakeet v3, Parakeet Ultra, Parakeet Redux: CC-BY-4.0. Orukeet: CC-BY-SA-4.0. Nemotron unified: OpenMDW-1.1 (NVIDIA: commercial and non-commercial use). All allow commercial use. The FastConformer Romanian 114M has no license on Hugging Face (no model card), so it is not clear that it may be used at all; ask its authors before using it for work.

Not included, as of November 2026:
- **Meta Seamless M4T v2** (8.9 %): only available as PyTorch weights (~9 GB), so it would need a Python runtime; non-commercial license; less accurate than Canary.
- **Other cloud services**: need an API key and send the audio off the machine, like ElevenLabs (which is included, as an option).
- **NVIDIA Nemotron 3.5 streaming** (26–32 %): much worse on Romanian. **Meta Omnilingual**: its strong variant is a 7B model with no Mac runtime.
- **Alibaba Fun-ASR-MLT-Nano** (Romanian among its 31 languages): 67 % WER here on 2026-11-08 (100 FLEURS clips), before its decoder started repeating itself and the run stopped. Through transcribe.cpp it writes Romanian-sounding gibberish ("Bunazīvā, monumesskai…" for "Bună ziua! Mă numesc…"), with or without the language hint. Its license (FunASR Model License v1.1) is also unclear about commercial use.
- **NVIDIA Nemotron 3.5 Transcribe 30B** (6.0 % on FLEURS Romanian): 34B parameters, offline only, for data-center GPUs. **Microsoft VibeVoice-ASR**: 9B, and its live version has no Romanian.
- **Voxtral (also Realtime), Phi-4, Granite Speech, Kyutai, Moonshine, Cohere Transcribe**: no Romanian.

## Benchmarking this app on your computer

`npm run benchmark:suite` measures every downloaded local model on open audio and exports the results with a description
of the computer, so people with different Macs and PCs can run it and send the numbers back. It takes about an hour
(the budget is yours to set, up to two hours) and needs nothing private: the audio is the FLEURS Romanian test set
(Google, CC-BY-4.0, ~500 MB, downloaded once into `benchmarks/data/`), and the noisy, quiet, far-away and silent inputs
are made from it on the spot, the same on every computer.

```bash
git clone https://github.com/Denis-Feier/local-word-transcriptor.git && cd local-word-transcriptor
npm install
npm run benchmark:suite -- --install --label my-laptop        # downloads every model this computer can run, then measures them (~1 h)
```

**Several computers, the same run.** `npm run setup:tests -- --label my-pc` gets a Mac, a Windows PC or a Linux box
ready for the benchmark and the stress tier together: it installs the dependencies, downloads the models both need
(the benchmark's default is Canary, Parakeet Ultra and both Qwen3-ASR; `--models all` for every model this computer can
run) and the FLEURS set, checks the computer (on mains power, not in Low Power Mode or Power saver, disk, nothing else
running, the models whole) and prints the two commands to run and the folders to send back. `--check` only checks,
`--stress` or `--benchmark` sets up one of them. To set up and run both in one go:

```bash
npm run benchmark-then-stress                                 # the setup, then the benchmark (~1 h), then the stress tier (~5 h)
npm run benchmark-then-stress -- --models all --label my-pc   # every model this computer can run, named in the results
```

It is `npm run setup:tests -- --run`: the stress tier starts once the benchmark has ended, also if the benchmark failed.

What it measures, per model, through the app's own transcriber (so the numbers are what the app gets):

| Stage | Clips | What comes out |
|---|---|---|
| Load | — | time to ready, the device it runs on (GPU or CPU, and why not the GPU), memory taken, the slower first sentence |
| Accuracy and speed | 100 | word error rate (with diacritics, without, and without the sentences that have digits), times faster than real time, ms per sentence by sentence length |
| Live text ([#27](https://github.com/Denis-Feier/local-word-transcriptor/issues/27)) | 40 | each sentence replayed on the app's live-guess schedule: how many words shown are later taken back (erasure), how often, how much of the sentence is on screen before the final line, when the first words appear, how long the final takes after the pause; raw and with Steady live text |
| Noise, a quiet speaker, a mic across the room | 25 | WER with noise at 20 dB and 10 dB SNR, the speaker 20 dB quieter, the mic across the room, against the same clips clean |
| Long sentences | 3 each | 20 s and 40 s of joined speech: time, speed and WER (the app cuts sentences at 20 s by default) |
| Silence | 4 | 3 s and 10 s of silence, an empty room, a fan next to the mic: what the model invents |

Options: `--minutes 60` (the budget, at most 120; the stages shrink on a slow computer and stop at the deadline, marked ⏱),
`--parallel 2` (models side by side; speeds are only comparable at 1), `--models canary-1b-v2,orukeet`,
`--clips 200 --live 60 --robust 40` (bigger stages), `--label` (a name for the computer in the results), `--name <run>`
(resume an interrupted run; models already measured are kept), `--fresh` (measure them again). The ElevenLabs cloud model
is never included: it bills and sends the audio away.

The results go to `benchmarks/runs/<date>_<label>/`: `report.md` (the tables), `run.json` (everything, including every
clip's text per model, and the computer: OS, CPU, RAM, GPU, Node and app version; no user or host name) and
`models/<id>.log`. To send them back, open an issue or a pull request with that folder. The whole FLEURS set, for the
published ranking, is `npm run benchmark` (`benchmarks/results/fleurs-ro.md`, ~2 h for every model).

**Noise removal ([#75](https://github.com/Denis-Feier/local-word-transcriptor/issues/75)).** `npm run benchmark:denoise`
asks whether cleaning the audio before transcription would help: it makes the suite's noisy, quiet and far-away inputs,
one more with another person talking 10 dB under the speech, and the 100 clean clips; cleans them with each cleaner;
transcribes before and after with Canary 1B v2 and Parakeet Ultra; and judges the plan's gate: noise at 10 dB down by a
third, the clean clips unchanged, some gain with the other voice. The cleaners: DeepFilterNet 3 through its own
command-line build, as it comes and with its attenuation limited to 12 dB (it failed the gate on 2026-12-17), and
sherpa-onnx's denoisers through the `sherpa-onnx-node` the app already ships: DPDFNet-8 the same two ways, GTCRN, and
VoxLock, which keeps one person's voice and removes the others, with that voice taken from the clip or from its clean
recording. Each program and model is downloaded once into `models/` and checked against its SHA-256; `--variants` runs
some of the cleaners. Results in `benchmarks/denoise/<date>_<label>/report.md`. It ships nothing in the app.

**Streaming live text ([#109](https://github.com/Denis-Feier/local-word-transcriptor/issues/109)).** `npm run
benchmark:live-stream -- --stream models/nemotron-labs-unified-asr-0.6b-Q8_0.gguf` asks whether a streaming model should
write the grey live line while Canary keeps writing every final line: Nemotron unified 0.6B
([GGUF](https://huggingface.co/handy-computer/nemotron-labs-unified-asr-0.6b-gguf), Q8_0, 740 MB, into `models/`) streams
each of the suite's 40 live-text sentences through transcribe.cpp at 0.32, 0.56 and 1.12 s of look-ahead, against
today's live line (Canary's guesses with Steady live text): first words, erasure, coverage, the words the final
replaces, the stream's own WER, model and CPU time, memory with both models loaded. Results in
`benchmarks/runs/<date>_live-stream_<label>/report.md`. On the M5 (`2026-12-22_21-27_live-stream_mac-m5`) the first words
came at best 0.4 s sooner (1.8 s against 2.2 s) and the line took back about three times as many words (erasure 0.59–0.72
against 0.21), so the app has no streaming setting.

## Comparing models on your own audio

Published benchmarks are read speech recorded close to the mic. The only reliable test is your room, your voices, your vocabulary:

1. Tick **Save audio** in the page and record a real conversation (10–30 min is plenty). The audio is saved as `transcripts/<date-time>.wav`.
2. Run every downloaded model over exactly the same utterances (the ElevenLabs cloud model only with
   `--models elevenlabs-scribe-v2`, since it sends the recording to ElevenLabs and bills for it):
   ```bash
   npm run compare -- transcripts/2026-10-29_21-00-43.wav
   ```
3. Optional but best: correct one transcript by hand, save it as `reference.txt`, and get word error rates:
   ```bash
   npm run compare -- transcripts/2026-10-29_21-00-43.wav --ref reference.txt
   ```

The report (speed, WER, and every model's full transcript) is written to `transcripts/<name>.compare.md`.

## Calibrating a speaker

The app can measure whether a person is heard better with settings of their own than with the room's, from about
3 minutes of them reading on the mic they use in meetings, and save what it finds as a profile (above). Nothing leaves
the computer: the speech is written out only with a model on this computer, never with ElevenLabs.

1. Open the calibration: *Calibrate Mic N…* in a mic's profile menu (that mic is filled in), **Calibrate a person…**
   in Settings → Profiles, or in the desktop app **Help → Calibrate a speaker…**; from source,
   <http://localhost:3000/?calibrate> while `npm start` runs. One calibration window at a time: asked for another mic
   while it is open, it offers to switch until the recording starts, and after that says to finish there first. The
   screens (Romanian or English) check the mic, then
   lead the person through 10 s of quiet, 20 sentences shown one at a time, and a minute of free talk (about a minute
   more with **mixes Romanian and English**). Esc pauses; R reads a sentence again, S skips it.
2. The app analyses the recording (usually under a minute; **Cancel** stops it, and the recording stays on the page to
   analyse again). It is refused while a meeting is being recorded: stop the meeting, then **Try again**. Choosing
   another model for the room stops it too (it writes the sentences out only with the model it started with).
3. The result says whether this person gets settings of their own, and why (sentences no longer cut in two, short
   replies such as "Da." heard, fewer words wrong), or that the room's settings suit them; **Details** shows the
   numbers. Notes say what to do better next time (a mic too far away, a sentence that did not match the script), and
   that words were not measured when the room's model is ElevenLabs or none is ready.
4. **Save profile** under a name no other profile has; *Use it on Mic N now* gives it to that mic and turns on
   *Each mic its own* (the last screen names the profiles other mics had before, which are back). The recording is
   then deleted, unless **Keep the recording** was ticked: once the profile is saved it goes to
   `calibration/` (in the desktop app, the data folder's `calibration/`: **Help → Open calibration folder**) and the
   last screen shows the command to analyse it again on the command line:
   ```bash
   npm run calibrate -- calibration/2026-12-18_15-00-00_Ana.wav --marks calibration/2026-12-18_15-00-00_Ana.marks.json
   ```
   The app's marks say where each sentence was read, so nothing needs correcting by hand. If it cannot be kept (a
   full disk), the profile is saved all the same and the last screen says why, with **Try again**; the recording
   stays until it is kept or you leave that screen.

Without the app's screens, print the script, have the person read it on their own mic with **Save audio** ticked,
and let the tool find the sentences:
```bash
npm run calibrate -- --script                               # add --mixed for people who mix Romanian and English
npm run calibrate -- transcripts/2026-12-18_15-00-00.wav    # --mixed if part 3 was read
```
It finds the script's items in the recording by level and writes `<name>.marks.json` and `<name>.marks.txt` beside it.
If some look wrong (a sentence skipped, split or read twice), it stops there and names them: open the WAV in Audacity,
import the `.marks.txt` labels (File → Import → Labels), correct them, export them, and run again with
`--marks <labels.txt>` (or `--marks <name>.marks.json` if they were right).

It runs the voice detector at thresholds 0.30 to 0.70, replays each through the app's own segmenter at pauses of 0.5
to 1.5 s and shortest speeches of 0.15 to 0.35 s, counts sentences cut in two, merged and missed (short replies such as
"Da." apart) and lines with no speech, then transcribes the room's settings and the best setting at each threshold with
the model (`--model`, the one you use by default; `--no-model` for the counts alone) and scores them. It recommends
settings only if they save at least one sentence or 0.5 WER points (and are not 0.5 points worse), changing as little
as it can; otherwise it says the room's settings suit this person. With `--mixed`, models that are told the language
(Whisper, Canary, Apple, ElevenLabs) also transcribe every sentence told English. `--models a,b` adds other models' WER
(report only). The report is `<name>.calibration.md` (and `.json`) beside the recording.

## Tips for a room with several speakers

- **Put the laptop in the middle** of the group, screen up. The built-in mics face the keyboard area.
- **An external USB conference or boundary mic** helps the most for people at the far end of the table. Pick it under **Microphone**.
- **Noise suppression** is off by default because the browser's filter can swallow quiet, distant voices. Turn it on if there is steady background noise (air conditioning, traffic).
- The page keeps the screen awake while recording or playing on a speaker. If the server restarts mid-meeting, the page keeps recording and sends the buffered audio once it reconnects, into the same transcript file. It keeps the newest 5 minutes: after a longer outage the oldest audio is dropped, and the page says how much was lost. If the server stops answering but its connection stays open (the computer running it goes to sleep, or the process hangs), the page notices within 15 s, says "Server not answering; still recording…" and keeps the audio the same way, sending it once the server answers again.
- Overlapping speech (two people at once) is transcribed as one mixed sentence. Turn-taking works best, or give
  each speaker their own mic (see *Two microphones*).

## How it works

```
Browser                       Node (server.ts)                            Speech model
mics → AudioWorklet ─WS─▶  Silero VAD + Segmenter per mic        ──▶   whisper-server (whisper.cpp, GPU)
      16 kHz Float32        (crosstalk gate between mics)              transcribe.cpp (GPU, in-process)
                            ├─ while speaking: live guess
                            └─ on pause: final + save                  python/nemo_server.py (NeMo, GPU via MPS)
      transcript UI ◀──WS── text cleanup (diacritics,                  Apple speech helper (macOS picks the chip)
                            hallucination filter)
```

**GPU first, CPU as the fallback.** Every model that can use the GPU does: transcribe.cpp picks the GPU itself
(Metal on a Mac), whisper-server uses it by default, and `python/nemo_server.py` puts the NeMo models on it through
PyTorch's MPS (`--device auto`; operations MPS lacks run on the CPU, `PYTORCH_ENABLE_MPS_FALLBACK=1`). Jackrabbit's
4-gram language-model search runs on the CPU in any case: only its acoustic model moves. If a model cannot load or
run on the GPU, it is loaded again on the CPU (whisper-server with `--no-gpu`, the NeMo server with `--device cpu`)
and keeps working, slower. A model that fails on the GPU in the middle of a meeting moves to the CPU too: the NeMo
server on any GPU error, a transcribe.cpp model when the CPU can transcribe the sentence the GPU could not. The page's
status says where the model runs ("Canary 1B v2 · ready on GPU"; hover it for the device, e.g. Metal, and for why the
GPU was not used), and the terminal says why too. On Windows the transcribe.cpp models reach the GPU through Vulkan,
so any graphics card whose driver supports Vulkan is used, NVIDIA ones back to the GTX 600 series included. Two small exceptions stay on the CPU on purpose: the Silero voice detector
(a 2 MB model run every 32 ms, where handing work to the GPU would cost more than it saves) and Apple's dictation,
where macOS decides. In Docker there is no GPU, so everything runs on the CPU there.

| File | Role |
|---|---|
| `web/pcm-worklet.ts` | Takes one input per mic, downsamples to 16 kHz mono, sends 100 ms chunks with every mic's audio side by side |
| `web/mics.ts` | Lists the audio inputs and records one or more of them together; reconnects a mic that comes back |
| `web/speaker.ts` | Plays the mics on the speaker chosen for the room: full quality, low delay, separate from the transcription |
| `web/app.ts` | UI: models, mic and speaker choice, live and final lines (coloured per mic), wake lock, reconnect buffering |
| `web/backlog.ts` | The audio kept while the server is unreachable: the newest 5 minutes, and what a longer outage lost |
| `web/devices.ts` | A number for every device the page has used, sent with each capture so the server keeps each mic's noise level by device |
| `web/order.ts` | The order of the lines, the order they were spoken in: one rule for the page, Copy, Download and the saved `.txt` |
| `web/stage.ts` | Projector view: large centred captions, display preferences, full screen; also the caption window (`/?display`) |
| `web/settings.ts` | Settings panel: live speech-detection sliders (`lib/tuning.ts` on the server) and projector display options |
| `web/profiles.ts` | Per-mic settings in the page: Settings › Microphones (the same settings for all mics, or each mic its own profile), Settings › Profiles (new, edit, delete, in place), and each mic's profile button, menu and line in the main window |
| `web/theme.ts` | The four themes: the one chosen (or the system's, until one is), every switch, and the other windows following it; `public/style.css` holds their colours and fonts |
| `public/` | The page as the browser loads it: `index.html`, `style.css` and the JavaScript `tsc` emits from `web/*.ts` (`npm run build:web`; committed, so no build step is needed to run the app) |
| `server.ts` | Static files, WebSocket (only from its own page), model downloads and switching |
| `lib/vad.ts` | Speech detectors: Silero (neural, default) and a loudness fallback |
| `lib/segmenter.ts` | Turns detector frames into utterances: pre-roll, pause timeout, splits monologues longer than 20 s at the quietest point |
| `lib/session.ts` | One browser tab: a segmenter per mic, schedules live guesses and finals (or streams each sentence to a streaming model), drops a sentence another mic heard more clearly, writes transcript/audio files |
| `lib/profiles.ts` | Per-mic profiles: named speech-detection settings (threshold, pause, shortest speech, longest sentence) and a model, saved in `profiles.json`, names unique; with *each mic its own*, a mic uses the profile assigned to it, else the room's settings and model |
| `lib/model-pool.ts` | A model per mic: the room's model, plus one loaded copy of each other model a mic's profile names, shared by the mics that name it and unloaded once none does; a memory estimate and a warning when more than one is loaded |
| `lib/crosstalk.ts` | With several mics: decides which mic each moment of speech belongs to, by clarity above each mic's own noise |
| `lib/transcriber.ts` | Owns the active model, serialises requests, switches models, restarts a crashed model (after 4 quick crashes, retries it every 30 s) |
| `lib/engines/*.ts` | One adapter per runtime: whisper.cpp, transcribe.cpp, Python/NeMo, Apple speech, ElevenLabs (`elevenlabs.ts`: a realtime connection per sentence). `sidecar.ts` is the shared logic for models served by a separate process; `child.ts` runs an engine that would load into the server (sherpa-onnx's Parakeet Redux) in a Node process of its own, so unloading it gives all its memory back |
| `python/nemo_server.py` | Small local HTTP server that runs NeMo models (Jackrabbit, the UPB FastConformer) for the Node app; its environment lives in `python/.venv` |
| `lib/models.ts` | Model catalogue, download, unpack, and conversion of Whisper fine-tunes (`lib/convert-whisper.ts`) |
| `lib/text.ts` | Fixes ş/ţ → ș/ț, removes `[Muzică]` tags, drops Whisper's known silence hallucinations ("Mulțumim pentru vizionare!") |
| `scripts/compare.ts` | Runs several models over one of your recordings and reports speed and WER |
| `scripts/calibrate.ts`, `lib/calibrate.ts`, `lib/calibration-script.ts` | A speaker's calibration (`npm run calibrate`, [#78](https://github.com/Denis-Feier/local-word-transcriptor/issues/78)): the read-aloud script, and which speech-detection settings suit one person on their own mic |
| `scripts/benchmark.ts` | Scores models on the whole FLEURS Romanian test set (`npm run benchmark`) |
| `scripts/setup-tests.ts`, `test/preflight.ts`, `test/system.ts` | Gets another computer ready for the benchmark and the stress tier (`npm run setup:tests`; `npm run benchmark-then-stress` also runs both, the benchmark first), the checks before a stress run (`STRESS-PRE`), and the tier's readings on macOS, Windows and Linux |
| `scripts/benchmark-suite.ts`, `lib/benchmark/` | The shareable one-hour benchmark (`npm run benchmark:suite`): accuracy, speed, live-text steadiness, noise, long sentences, silence, exported with the computer's description |
| `scripts/denoise-bench.ts`, `lib/benchmark/denoise.ts`, `lib/benchmark/sherpa-denoise.ts` | The noise-removal measurement of #75 (`npm run benchmark:denoise`): the benchmark's inputs before and after DeepFilterNet 3 and sherpa-onnx's denoisers (DPDFNet, GTCRN, VoxLock), and gate G75 |
| `scripts/live-stream-bench.ts` | The streaming live text measurement of #109 (`npm run benchmark:live-stream`): Nemotron unified streaming the live line beside Canary's final, against Canary's guesses with Steady live text |
| `Dockerfile`, `docker-compose.yml` | The Docker image and how it is started |
| `desktop/main.ts` | The desktop app (Electron): starts the server in the background, opens its page, sends the caption window to the projector, data folders per user; a window shows once painted, in the theme's colour |
| `desktop/port.ts` | The desktop app's port: always 41721 while it is free, so the page keeps its theme, mics and projector settings |
| `scripts/bundle.ts` | What the installers carry beside the app (`npm run dist:*` runs it): the default model and the voice detector, and on Windows the Visual C++ runtime, gathered into `bundle/` |
| `docs/manual/` | The user manual: `manual.en.html` / `manual.ro.html` (the text), `manual.css`, `img/` (screenshots) and the PDFs built from them |
| `scripts/manual.ts` | Builds the manual (`npm run manual`): screenshots of the page with the UI test's fake microphones, then a PDF per language; `--pdf-only` skips the screenshots |
| `types/` | The contracts shared between modules, imported as types only: the WebSocket protocol (`protocol.ts`), the model catalogue (`model.ts`), the configuration (`config.ts`), the engine interface (`engine.ts`), the audio shapes (`audio.ts`), a speaker's calibration (`calibration.ts`), the page's (`page.ts`) and the tests' (`test.ts`) |
| `test/smoke.ts` | End-to-end check on any OS: server, automatic model download, transcription of `test/fixtures/ro.wav` (one mic and two); with `--app dist`, the same through a built app, which must need no download |
| `test/run-all.ts` | Runs the whole test plan (`TESTING.md`): logic, server, two-mic conversations, the page in Electron, a robot user, accessibility, privacy, and on Linux every screen's look and a virtual meeting room (the desktop app with software microphones and a speaker); `npm test` |
| `test/verdict.ts` | One page out of every run of a commit: safe or not, and why (`npm run verdict`; also in each GitHub run) |
| `test/quality.ts` | Is the text still as right, and as fast, as in the version approved last? Both hear the same recordings in turn (`npm run test:quality`; `npm run quality:approve` moves the mark) |
| `test/planted.ts` | Do the tests notice a bug? Puts 40 bugs, one at a time, into a copy of the app and runs the tests (`npm run test:planted`, hours) |
| `test/tester.ts` | Lets Claude use the real app as a given person would (`/tester`, `.claude/skills/tester/`) |
| `.github/workflows/tests.yml` | Runs the test plan on every pull request and on main, on GitHub's Linux machines, and opens the desktop app on Windows and a Mac; ends with one page, *Safe or not, and why* |
| `.github/workflows/nightly.yml` | Every night on main: the robot user for an hour, and a meeting of an hour in the virtual meeting room |
| `.github/workflows/weekly.yml` | Every Sunday: do the tests notice the bugs of `test/planted.ts`? |
| `.github/workflows/desktop.yml` | Builds and tests the Mac and Windows installers on GitHub; publishes them on version tags |

Live guesses refresh every 0.5 s, or less often for slow models (twice the model's average inference time), so they never delay the final text.

## Configuration (environment variables)

The speech-detection values (`VAD_THRESHOLD`, `VAD_SILENCE_MS`, `VAD_MAX_SEGMENT_SEC`, `PARTIAL_EVERY_SEC`, `CROSSTALK_DB`) can also be changed live in **Settings**, which overrides them until *Reset to defaults*.

Any of these can also go in `.env.local` (git ignores it; see `.env.example`), one `NAME=value` per line. Real environment variables win.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | Web UI port |
| `MODEL` | last used, else `canary-1b-v2` | Start with this model |
| `LANGUAGE` | `ro` | Language code passed to models that take one |
| `VAD` | `silero` | `energy` switches to the simple loudness detector |
| `VAD_THRESHOLD` | `0.5` | Silero speech threshold. Lower (e.g. `0.35`) to catch quieter, farther voices |
| `VAD_SILENCE_MS` | `700` | Pause that ends a sentence. Raise (e.g. `1000`) if sentences get cut while people think |
| `VAD_MAX_SEGMENT_SEC` | `20` | Longest utterance before a forced split |
| `PARTIAL_EVERY_SEC` | `0.5` | Fastest refresh of the live guess |
| `MAX_MICS` | `4` | How many microphones can be used at the same time: 1 to 4 |
| `CROSSTALK_DB` | `8` | With several mics: a mic ignores speech it hears this many dB less clearly than another mic (Settings → *Mic separation*) |
| `INITIAL_PROMPT` | empty | Whisper only: names or jargon to prime the first sentence, e.g. `INITIAL_PROMPT="Ședința cu Andrei și Mihaela despre Kubernetes."` Later sentences use the previous text as context automatically |
| `THREADS` | `4` | CPU threads for the models (Parakeet Redux runs on the CPU only) |
| `NEMO_DEVICE` | `auto` | Where the NeMo models run: `auto` (the GPU, MPS on a Mac, else the CPU), `mps` or `cpu`. Only to compare speeds; the CPU is used anyway when the GPU fails |
| `DEBUG` | unset | `DEBUG=1` prints model logs and per-sentence timings |
| `ELEVENLABS_API_KEY` | unset | Your ElevenLabs key: offers the cloud model, which sends the speech to ElevenLabs (*ElevenLabs, in the cloud*) |
| `ELEVENLABS_BASE_URL` | ElevenLabs' main API | Another ElevenLabs region, e.g. `https://api.eu.residency.elevenlabs.io` |
| `PROFILES_FILE` | `profiles.json` | The per-mic profiles (the desktop app: in its data folder; Docker: `/app/state`). Never in git or the Docker image |
| `ENV_FILE` | `.env.local` | The file these variables are also read from (the desktop app: `.env.local` in its data folder) |

## Tests

`npm test` runs the test plan in [TESTING.md](TESTING.md) (~8 min; `npm run test:quick` ~1 min, `npm run test:full`
~35 min with every speech engine, and accuracy and speed compared with the version approved last). It includes a robot user, which presses, types and unplugs mics at random while rules that must always hold are checked, an accessibility check, a check that the app contacts no other computer by itself, and on Linux a comparison of every screen, in the four themes, with its last approved picture (`npm run pictures:approve` after a change that is meant). GitHub runs it on every pull request and says in one page whether the change is safe, and why. Each run writes a signed report to `test-results/` (the exact moment it started as its id, the computer's hardware and software, one row per test). The plan, the per-merge routine and
the checklist for testing with real microphones are in TESTING.md. `npm run typecheck` runs the TypeScript checker
alone; every tier runs it as `STATIC-06`. The stress tier (`npm run test:stress`, ~5 h, TESTING.md §14) runs on macOS,
Windows and Linux; `npm run setup:tests` gets another computer ready for it (see *Benchmarking*). The page's sources are `web/*.ts`: after editing them, `npm run build:web` emits them into `public/`
(`npm run watch:web` does it on every save), and `STATIC-07` fails while `public/` is stale. How the code became TypeScript, and the decisions behind the setup: [docs/typescript-migration.md](docs/typescript-migration.md).

## Testing without a microphone

```bash
say -v Ioana -o /tmp/ro.aiff "Bună ziua, ce mai faceți? Astăzi vorbim despre vreme."
afconvert -f WAVE -d LEI16@16000 -c 1 /tmp/ro.aiff /tmp/ro.wav
npm start                                                        # terminal 1
npm run test:wav -- /tmp/ro.wav --model canary-1b-v2              # terminal 2, streams in real time
```

Two mics: `--mic2 other.wav` streams a second speaker alongside. `--bleed 15` lets each mic also hear the other
speaker 15 dB quieter, `--lag 150` delays mic 2 like Bluetooth, and `--gain2 12` makes it louder. `--mic2 silence
--only-mic 1` checks that a mic hearing only the other person stays silent:

```bash
npm run test:wav -- test/fixtures/ro.wav --mic2 silence --bleed 6 --lag 150 --only-mic 1 --expect munții
```

A real two-mic session recorded with *Save audio* replays exactly as it was heard, which is the way to tune
**Mic separation** for a room. With `DEBUG=1 npm start` the server also prints, every 10 s, each mic's noise level
and how much of the speech it heard was kept as its own:

```bash
npm run test:wav -- transcripts/<stamp>-mic1.wav --mic2 transcripts/<stamp>-mic2.wav
```

## Troubleshooting

- **Start does nothing / mic blocked**: allow the mic in the browser's address bar, and in *System Settings → Privacy & Security → Microphone* for your browser. Use `http://localhost`, since browsers only allow the mic on localhost or HTTPS.
- **Far-away people are missed** (the indicator stays on "listening"): `VAD_THRESHOLD=0.35 npm start`, or use an external mic.
- **Sentences cut mid-thought**: `VAD_SILENCE_MS=1000 npm start`.
- **Port in use**: the transcriber is probably already running in another terminal. Stop it (Ctrl+C), or use `PORT=3001 npm start`.

## Limits

- Speakers are told apart only by microphone (one mic per person, up to four): no voice-based speaker labels yet. See *Next steps*.
- Final text appears ~1 s after someone stops talking (0.7 s pause detection plus inference).

## Next steps

- **Speaker labels**: sherpa-onnx (already installed) includes speaker-embedding models. Each final sentence could be tagged "Speaker 1 / 2 / 3" by voice similarity, live.
