# Datasets and test audio

What audio the project has measured on, what each source is good for, and what we learned about measuring
Romanian speech recognition. Written on 2026-11-30 as a handover; the numbers come from `benchmarks/`, `TESTING.md`
and the issues named below.

## Summary

| Source | What it is | Where | Used for | Leaves the computer? |
|---|---|---|---|---|
| FLEURS Romanian, test split | 883 read sentences, 152 min, Google, CC-BY-4.0 | `benchmarks/data/fleurs-ro/` (downloaded, not in git) | accuracy ranking of every model, the one-hour suite, issue reproductions | public data, fine to share |
| The 100-clip FLEURS selection | a fixed, evenly spread subset of the 883 (16 min) | picked by `lib/benchmark/` | `npm run benchmark:suite`, comparable across computers | public |
| Synthetic conditions | noise at 20 and 10 dB SNR, a speaker 20 dB quieter, a mic across the room, silences, an empty room, a fan | made on the fly from FLEURS by `lib/benchmark/audio.ts`, seeded | robustness and hallucination checks | public |
| The synthetic meeting | hours of 2–3 person meetings voiced from a Romanian sentence bank | `test/meeting.ts`, `test/fixtures/meeting-ro.txt` | the stress tier (crosstalk, delay, memory, drift) | public |
| Test fixture | `test/fixtures/ro.wav`, a short Romanian clip | in git | smoke test, CI, two-mic scenarios | public |
| Real recordings | meetings recorded with *Save audio* | `transcripts/*.wav` on the user's Mac | `SCN-04`, tuning *Mic separation*, `npm run compare` | **never**: private, stays on that Mac |

## FLEURS Romanian (the main benchmark)

- **What:** the `ro_ro` test split of Google's FLEURS: 883 sentences read by native speakers, recorded close to the
  mic, 16 kHz. Licence CC-BY-4.0, about 500 MB. `npm run benchmark` and `npm run benchmark:suite` download it once into
  `benchmarks/data/fleurs-ro/` (`lib/benchmark/dataset.ts`). A copy also sits in the project's shared files.
- **Layout:** `test.tsv` (columns: id, file, raw transcription, normalized transcription, characters, samples, gender)
  and `test/<id>.wav`.
- **How we score it** (`lib/wer.ts`, `scripts/benchmark.ts`): corpus-level WER (all errors over all reference words)
  against the *raw* transcription, lowercased, punctuation removed, as the Open ASR Leaderboard does. Two numbers:
  *with diacritics* ("sa" for "să" is an error) and *diacritics ignored* (how published numbers are computed). The
  one-hour suite adds a third, *no digits*, which leaves out the sentences whose reference has digits.
- **Results:** the full 883-clip table is `benchmarks/results/fleurs-ro.md`, per-clip transcripts in
  `benchmarks/results/fleurs-ro/<model>.json`. Two runs of the one-hour suite on the Apple M5 (24 GB):
  `benchmarks/runs/2026-11-02_20-09_mac-m5/` (12 models) and `benchmarks/runs/2026-11-08_17-28_mac-m5/` (the #60
  models beside Canary and Parakeet Ultra, which scored exactly as on 11-02). See [models.md](models.md).

### What we learned about it

1. **Three clips are not a benchmark.** The first README ranked models on three synthetic clips of ~100 words, where
   one word is 1 %. Everything scored 0–5 % and nothing could be told apart. FLEURS (883 sentences) replaced it on
   2026-10-30, and the ranking has rested on it since.
2. **100 well-spread clips are a fair proxy for 883.** The six models measured on both land within a point of their
   full-set numbers, so the one-hour suite uses 100 clips and can run on anyone's computer in about an hour.
3. **Digits written as words cost points that are not errors a reader cares about.** Some models write "o sută" for
   "100". The UPB FastConformer scores 11.6 % overall but 8.0 % without the sentences that have digits (Canary 6.2 %).
   Read the *no digits* column before ruling a lowercase model out.
4. **Diacritics matter for some models only.** Whisper turbo drops them: 11.9 % with, 9.2 % without. Most models
   differ by less than half a point. The app fixes ş/ţ to ș/ț itself (`lib/text.ts`).
5. **Published numbers and ours mostly agree for FLEURS, but not for anything else.** Canary: 6.6 % published,
   6.6 % here on 883 clips. Numbers that models report on their own Common Voice or in-house test sets (3–5 %) are not
   comparable: those models are trained on very similar recordings and scored differently. ro-fast-conformer reports
   ~3 % on its own sets and scored 11.6 % on FLEURS.
6. **FLEURS flatters every model.** It is read, close-mic speech by one person. A real room with several people,
   overlap and distance scores worse for every model. That is why the suite adds noise, a quiet speaker and a far mic,
   and why the README tells people to test on their own recordings (`npm run compare`).

## The synthetic robustness inputs

Built from FLEURS on the spot by the one-hour suite, seeded, so they are identical on every computer and nothing
private is needed:

| Condition | How | What it showed (2026-11-02, M5) |
|---|---|---|
| White noise at 20 dB and 10 dB SNR | added to 25 clips | Canary 5.2 % clean → 8.8 % → 20.1 %; Jackrabbit holds up best (12.2 % at 10 dB); Apple dictation collapses (52.9 %) |
| A speaker 20 dB quieter | gain on 25 clips | almost no effect on any model except Apple dictation (+5.7) |
| A mic across the room | room simulation on 25 clips | +0.5 to +3 points for most models, +13 for Apple dictation |
| Long sentences | clips joined to ~20 s and ~40 s | every model copes at 20 s except the readerbench Whisper (92 % WER); the app cuts sentences at 20 s anyway |
| Silence and noise alone | 3 s and 10 s of silence, 5 s of an empty room (−50 dBFS), 5 s of a fan by the mic (−30 dBFS) | NeMo-family models invent nothing; Whisper fine-tunes invent text (readerbench 4 of 4, BuzzASR 1 of 4) |

Lesson: noise is the biggest gap. Canary loses ~15 points at 10 dB SNR. That is what [#75](https://github.com/Denis-Feier/local-word-transcriptor/issues/75)
(noise removal before transcription) would have to fix, and it must be measured before anything is built.

## The synthetic meeting (stress tier)

`test/meeting.ts` writes a meeting from a script and plays it 100 ms at a time, so hours of audio are never held in
memory. Design in `TESTING.md` §14.2.

- **Voices:** ~60 Romanian meeting sentences of 1–25 words (`test/fixtures/meeting-ro.txt`: short replies like "Da."
  and "Exact.", numbers, dates, names), voiced with macOS `say -v Ioana` at a different rate per person and cached
  locally (never committed). On Linux, where there is no Ioana voice, issue reproductions used `espeak-ng -v ro` or
  FLEURS clips instead.
- **Room model:** each mic hears its own person, everyone else `bleedDb` quieter, plus its own noise, lag and gain.
  Bluetooth is modelled as 150 ms late and +4 dB; a dropout is digital silence.
- **The 4-hour script:** reference block R, a third person sharing mic 1, a 20-minute presentation, a debate with half
  the turns overlapping, a coffee break with door and chairs, air conditioning rising 12 dB, flaky Bluetooth, layout and
  setting changes, then R again (R′). Comparing R′ with R shows what the hours in between changed.
- **Ground truth:** every utterance (person, mic, start, end, text) is logged, so accuracy, wrong-mic lines, phantoms,
  delay and clock drift are judged against the truth.

Lessons:

1. **Synthetic voices found every crosstalk bug the real recordings had,** and many more, because the truth is known.
   The open `SCN-04` failure on real voices (two-word fragments on the Bluetooth mic) was reproduced exactly with
   synthetic voices and FLEURS clips, then fixed (#3).
2. **An oracle model separates the session's bugs from the model's.** The issue reproductions for #3 and #47 used a
   stand-in "model" that returns the true text in a fixed 150 ms. With it, wrong-mic lines dropped from 15 to 0 after
   the #3 fix, which proved the remaining errors were the gate's, not the recognizer's.
3. **Playing at 8× changes how V8 behaves** (see [testing-and-measuring.md](testing-and-measuring.md)): memory numbers
   from an 8× meeting are not real-time numbers.

## Real recordings

Two real meetings recorded with *Save audio* in October 2026 (`transcripts/2026-10-29_23-27-58.wav`,
`transcripts/2026-10-30_10-39-26.wav`) were the first test of two mics on real voices and exposed the Bluetooth leak
(#3). The rules in `CLAUDE.md` and `TESTING.md` §2 apply: tests never read `transcripts/`, `.settings.json` or a real
microphone unless the person running them says so, and `transcripts/*.wav` never leave that Mac (not to git, not to a
cloud service, not to an issue).

## Datasets looked at but not used

- **Common Voice, MLS:** only seen through other people's numbers (Nemotron unified's 9.4 % is averaged over FLEURS,
  Common Voice and MLS). Not downloaded; FLEURS was enough for ranking and is cleaner to license.
- **FLEURS English (`en_us`):** has the same sentences as `ro_ro`, so it is the planned set for measuring an English
  speaker on Canary (#72), Romanian/English language ID (#73) and translated captions scored with chrF or BLEU (#74).
  Not downloaded yet.
