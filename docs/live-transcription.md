# Live transcription: what we built and what we learned

The ideas behind the live pipeline, the problems that real use and the stress tier found, and the decisions made
about them. Written on 2026-11-30 as a handover. Issue numbers link to GitHub; `TESTING.md` §14.5 has the full
evidence for every stress finding and §14.6 the decisions.

## The pipeline in one paragraph

The page captures each mic with an AudioWorklet, downsamples to 16 kHz mono and sends 100 ms chunks (every mic side by
side) over a WebSocket. On the server, each mic has a Silero voice detector and a segmenter that turns frames into
sentences (pre-roll, a 0.7 s pause ends a sentence, sentences over 20 s are cut at their quietest point in the last
5 s). While someone speaks, the whole sentence so far is re-transcribed for a grey live guess every 0.5 s (or twice the
model's own time, for slow models, so guesses never delay finals). At the pause the sentence is transcribed once more
in full, cleaned up (ș/ț, `[Muzică]` tags, Whisper's silence phrases) and published as a final line, saved to
`transcripts/<stamp>.txt`. With several mics a crosstalk gate decides which mic each moment of speech belongs to.
Final text arrives ~1 s after the speaker stops (0.7 s pause plus inference).

## Steady live text (#26, #27, #40)

**Problem:** live guesses re-transcribe the sentence every 0.5 s and attention-decoder models, Canary most of all,
revise earlier words, capitals and punctuation as audio arrives. On a projector the text jumped around, even though
Canary is the most accurate model.

**What we did:** LocalAgreement-2 (Macháček, Dabre & Bojar, *Turning Whisper into Real-Time Transcription System*,
2023): show only the longest common prefix of the last two guesses, never take a shown word back, and let the final
line replace the live line once. Words are compared ignoring case and punctuation, keeping the form already on screen,
so a comma or a capital appearing does not count as a rewrite. It runs on the server, so the page, the projector view
and the caption windows get the same text; it applies to streaming models' partials too (ElevenLabs). On by default,
per page (*Steady live text*).

**Measured** (#27, the one-hour suite's live-text stage: 40 sentences replayed on the app's guess schedule):

| | Erasure raw → steady (words taken back per final word) | Coverage steady (final words already on screen) |
|---|---|---|
| Canary 1B v2 | 2.07 → 0.28 | 73 % |
| Parakeet Ultra | 2.34 → 0.39 | 79 % |
| Jackrabbit | 1.17 → 0.09 | 82 % |
| Nemotron unified | — → 0.35 | 88 % |

Raw guesses rewrite 5–10× more. The cost is about one guess: words appear ~0.5 s later (Canary's first words 0.6 s
raw, 2.2 s steady).

**Lesson:** steadiness is a property you can measure per model and should rank on (#28 uses it), not only WER. A
real streaming model would add each word once, but the only Romanian one (Nemotron unified) goes from 9.4 % WER
offline to 13.4 % at 0.56 s latency, so re-transcribing with Canary plus LocalAgreement stays the better trade.

## Two microphones and crosstalk

The app's two-mic model is one mic per speaker. Each mic also hears the other person, quieter and (on Bluetooth)
~150 ms later. Keeping each speaker's words on their own mic without losing anyone's words was the hardest problem of
the project.

### How it works now

- **Gate before transcription** (`lib/crosstalk.ts`): for each moment of speech, compare each mic's clarity *above its
  own noise floor*. Each mic's noise is the quietest fifth of its last 50 quiet frames; until it has 25, no louder than
  its quietest moments, because a recording begun in mid-sentence takes its first words for noise. A mic ignores speech
  it hears more than *Mic separation* (`CROSSTALK_DB`, default 8 dB) less clearly than another mic.
- **Whose voice (`lib/voices.ts`, `CrosstalkGate.ownVoice()`):** each mic's power in three bands is compared with the
  best mix of what the other mics heard, one of which may be up to 0.38 s later than another. A sentence that stands out
  from that has a voice of its own mic's person in it, however much louder someone else was at the same time.
  Moments in which a mic's sound was lost (digital silence, on a computer that cannot keep up) are left out: there is
  nothing to compare with.
- **Whole-sentence check:** a sentence without such a voice that another mic heard more clearly overall (median, by more
  than half of *Mic separation*) is not transcribed at all.
- **Duplicate check after transcription** (`#heardBetterElsewhere` in `lib/session.ts`): a line is a copy only when
  half of its *own* words were on the other mic and that mic heard its time more clearly. A one-word line that is word
  for word a piece of another mic's overlapping line is a copy (`pieceOf`). A sentence with its own person's voice in it
  is never one. The other person's speech joined to the beginning or the end of a line is cut off before the model runs
  (`ownPart`).
- **Waiting:** a finished line waits for an overlapping sentence on the other mic only while that sentence could still
  make it a copy (two words to share, and the other mic heard its time at least as clearly). A one-word line also waits
  while the other speaker paused right where it ended (`pauseAfter`).

### How we got there

1. **Bluetooth leak (#3, PR #32).** On real recordings, 2-word fragments of one speaker appeared under the late, louder
   Bluetooth mic, and the duplicate check sometimes dropped a whole correct sentence: two lines sharing ≥ 2 words
   counted as the same speech, `SAME_WORDS` was relative to the *shorter* text (so a fragment could cancel a long line),
   and clarity was compared only over the overlap, which was the tail where the late mic still had sound. In the
   synthetic 4-hour meeting: 322 wrong-mic lines and 93 wrongly dropped lines. Three causes were found: a soft start
   noticed up to 0.8 s late had been learned as background noise (the mic then looked 10–20 dB noisier), the far mic
   sometimes hears the other person only 5–7 dB less clearly, and the duplicate rule. After the fix (34-minute meeting,
   Parakeet v3): wrong-mic lines 45 → 1, dropped as duplicates 21 → 0. A median rule for the whole-sentence check beat a
   25th-percentile rule and an envelope-correlation rule (it dropped 22/22 bleed segments in a debate and 58/59 in the
   short meeting, while keeping almost every short reply).
2. **Noise levels across a reconnect (#44, PR #53).** After a reconnect the gate started without noise levels and could
   only compare raw volume for 50 quiet frames, so the louder Bluetooth mic took the next sentences (solo caught ~70 %).
   The closing connection now leaves its mics' levels with the server, by transcript path, for the resuming one. Still
   open: after a server *restart* the levels are learned again.
3. **Three mics (#46, PRs #57, #58).** With three mics the last 0.7–0.9 s of a sentence leaked onto one or both other
   mics (29 wrong-mic lines in 953). Fixed with `pieceOf`, `ownPart` (then `theirsFrom`) and `pauseAfter` above.
4. **Lines waiting too long (#6/D5, #47, PR #56).** A line waited for any overlapping sentence on the other mic. Solo
   lines came ~8 s late in lively parts of a real-time meeting because a short "Da." said inside the other person's
   sentence was held for that whole turn. Holding only while a copy is still possible brought solo p95 from 2.5–8.0 s to
   ~1.06 s in five seeded replays, with identical lines.
5. **Two people at once (#124).** By loudness alone, one of two people talking at the same time often lost the sentence.
   `ownVoice` tells whose voice it is, and with several mics the page records without the browser's auto gain, which had
   moved each mic by ~10 dB on its own. Short replies inside someone's sentence are kept too since then, but at first
   with that person's last words in front of them: `ownPart` cuts those off.

### Known limits (accepted for now)

- When a person's own mic is much noisier than a clean mic farther away, their sentences can go to the clean mic
  (`KNOWN-01`). Before the first silence the gate can only compare raw volume (`UNIT-GATE-05`). A short calibration at
  Start, or learning the level difference once both have spoken, would fix both.
- A reply under ~0.4 s, said much more softly than the other person while they talk, can be dropped with their words:
  that is too short to tell whose voice it is.
- Two people on one table mic: accuracy drops 20–50 %, because each mic really contains both voices.
- The cross-mic copy check counts shared words, so it will not catch a copy transcribed in another language. Any
  per-mic language (#72) needs a two-mic test for that.

## Bluetooth, speakers and the room

- **macOS runs only one Bluetooth headset mic (HFP) at a time** (#15). With two Bluetooth headsets, the other sends
  digital silence. An aggregate device does not help. The app cannot lift the limit, so it detects ~5 s of digital
  silence, shows *no sound* on that mic's meter and suggests the headset's USB receiver (Logitech LIGHTSPEED, Jabra Link
  360) or a cable (#14). A Bluetooth mic plus any non-Bluetooth mic works.
- **Bluetooth speakers play ~0.2 s late.** The person talking hears it as an echo and stumbles; use a cable or USB
  speaker for the room. The app always opens with *Speaker: None* so it never howls by surprise.
- **A Bluetooth speaker with its own mic** (many karaoke speakers): leaving the mics on *System default* lets macOS
  record from the speaker's mic, which switches it to call quality and makes sound and text worse.
- **Mute per mic** sends exact zeros, so a muted mic cannot leak into the gate.
- **Noise suppression is off by default:** the browser's filter swallows quiet, distant voices.

## Reliability decisions (D1–D5, decided 2026-11-02)

| # | Question | Decision |
|---|---|---|
| D1 (#9) | The model falls behind the talk | Never drop a sentence. Tell the page once the oldest waiting sentence ended > 30 s ago ("Transcription is 45 s behind; a faster model would keep up"), update every 5 s, clear within 10 s of catching up |
| D2 (#10) | A reconnect | After a server restart or network drop, carry on the same `.txt` and WAVs with the clock going on (the page sends the transcript name and how much audio it sent). A page reload starts a new file, because the page starts empty |
| D3 (#11) | An outage longer than the page's 5-minute buffer | Keep the **newest** 5 minutes and say how much of the start was lost: after a long outage the newest minutes are what people are still discussing |
| D4 (#12) | A model that keeps crashing | After 4 quick crashes, retry every 30 s, the error shown until it works; picking another model or closing stops it |
| D5 (#6, #47) | How long a final line may wait for overlapping speech | Keep the wait (publishing at once would mean removing lines from the page and the `.txt` later), but only while a copy is still possible. Solo lines ≤ 2 s, lines over other speech ≤ 10 s |

## Bugs the stress tier found in the product (all fixed)

| Issue | What broke | Fix |
|---|---|---|
| #1 | A full disk with *Save audio* on crashed the server (`ENOSPC` outside a `try`); the WAV header counted audio never written | a failed write stops *Save audio* with one error; WAVs keep every whole sample with a matching header |
| #19 | On a full disk the `.txt` was cut mid-line, glued to the next line later, and every sentence sent its own error | a line that does not fit is truncated back (`ftruncate`); waiting lines are retried on each line, Stop, Clear and close; one error until a save works. Missing folders are not recreated (on macOS that would write to the boot disk under `/Volumes`) |
| #2 | Two recordings started in the same second shared files (one-second stamps; the second WAV truncated the first) | files are claimed with `'wx'`: `<stamp>-2`, `-3`, … |
| #4 | Each Silero detector holds ~3 MB of native memory V8 does not see and was rebuilt on every connection and setting change (300 detectors: 70 → 1,007 MB until a forced GC) | a pool of detectors, `reset()` and reused; a threshold change (which sherpa-onnx cannot apply in place) drops them and forces a GC |
| #5 | The page re-laid out and re-sorted every line on every message (0.46 → 3.1 ms per message from line 500 to 5,000) | lines in blocks of 100 with `contain: layout`; projector lines built only while a projector view or caption window is open (0.44 → 0.49 ms at line 5,000) |
| #7, #50 | The `.txt`, the page and Download disagreed on line order (finish order, sentence id, start time) | one rule in `web/order.ts` (connection, start, id) for page, Copy, Download and `.txt`; the `.txt` writes a line only once every earlier-starting sentence is settled |
| #8 | Every mic-layout change shifted the transcript clock up to 32 ms | unframed samples carry over to the new segmenters |
| #45 | A sentence being transcribed when the model process died or was switched was lost | it is sent again once a model is ready; the old model finishes what was queued before a switch |
| #62 | SIGTERM while a model loaded: the server did not exit and the loading engine was never killed | clean shutdown during load |
| #66 | One repeating decode moved Canary to the CPU for the rest of a meeting | see [models.md](models.md), GPU first |

## The desktop app and installers

- Electron app for Mac (Apple silicon, macOS 12+) and Windows 10/11, built by `npm run dist:*` or GitHub Actions; a
  version tag publishes a release.
- **Plug and play (#68):** the installers carry the default model (Canary, so ~1.2 GB), the voice detector and, on
  Windows, the Visual C++ runtime (14.40+) the speech engine needs. A smoke test transcribes a Romanian clip with the
  built app and nothing downloaded. Models that need Python, whisper.cpp or Xcode are hidden in the app.
- Not signed with a developer certificate yet. The Mac app is ad-hoc signed, which is what stops macOS calling the
  download "damaged"; users still need *Open Anyway* once.
- The user manual (English and Romanian PDFs, `docs/manual/`) must be rebuilt for each version (`/user-manual`, or
  `npm run manual`); `STATIC-05` fails while it is behind.

## Still not done

- Speaker labels on one mic (voice, not mic). transcribe.cpp's Sortformer (139 MB, up to 4 speakers) could label lines
  after the meeting from the saved WAV; live labels would need mlx-audio's streaming diarization (Mac only, Python).
  Not filed, since every speaker currently has their own mic.
- A speaker who is not Romanian (#72), switching languages (#73), translated captions (#74), noise removal (#75). See
  [candidates.md](candidates.md).
- Overlapping speech on one mic comes out as one mixed sentence.
