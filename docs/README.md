# Docs

The project's memory: what Live Transcriber has learned, written down so the next person (or agent) does not have to
rediscover it. The how-to for users is the top-level [README](../README.md); the test plan is [TESTING.md](../TESTING.md).

## What is here

| File | What it holds |
|---|---|
| [datasets.md](datasets.md) | FLEURS Romanian and the one-hour benchmark, the synthetic noise and silence inputs, the synthetic meeting, real recordings and the rules for them, and what we learned about measuring Romanian WER |
| [models.md](models.md) | Every model run, added, dropped or ruled out (Canary, Parakeet, Whisper, NeMo models, Omnilingual, Fun-ASR, Nemotron, VibeVoice, Qwen, …), with numbers and reasons; the runtimes; GPU first with CPU fallback; how to add a model |
| [live-transcription.md](live-transcription.md) | The live pipeline, Steady live text, two mics and crosstalk (the Bluetooth leak and its fixes), Bluetooth on macOS, the reliability decisions D1–D5, the bugs the stress tier found, the installers |
| [testing-and-measuring.md](testing-and-measuring.md) | The test tiers and the measuring lessons: memory on macOS, V8 at 8×, heat, keep-awake, judging delay, runs that ran nothing; reproducing issues without the Mac |
| [candidates.md](candidates.md) | **fish.audio** as a candidate, the ideas taken from mlx-audio, the open issues (#72–#75, #52) and smaller ideas |
| [history.md](history.md) | A dated timeline of the project |
| [typescript-migration.md](typescript-migration.md) | How the code became TypeScript, and the decisions behind the setup |
| [manual/](manual/) | The user manual (English and Romanian), its HTML sources and screenshots |

## The short version

- **The product:** a laptop on the table, Start, and Romanian text appears live, all on the computer. One or two mics
  (one per speaker), projector captions, a speaker for the room, transcripts saved as you go. Mac (Apple silicon) and
  Windows installers that work offline from the first start.
- **The model:** NVIDIA Canary 1B v2 on transcribe.cpp, on the GPU, is still the best for Romanian: 6.0 % WER on our
  FLEURS suite, ~175 ms a sentence on an M5. Nothing measured since October has beaten it locally. TranscribePsy2 0.6B (Tether,
  converted in the app from its checkpoint) is the recommended second since 2026-12-22, in place of Parakeet Ultra. ElevenLabs Scribe v2 Realtime is the only cloud option, opt-in with the user's own key.
- **Measure, don't trust cards.** Published numbers on a model's own test set are not comparable; FLEURS through the
  app's own transcriber is. Steadiness of live text, noise, silence and speed matter as much as WER.
- **Two mics were the hardest part.** Each mic hears the other person; Bluetooth is late and loud. The gate compares
  clarity above each mic's own noise, and the copy check needs half of a line's own words to match. Known limits remain
  for a very noisy close mic and soft short replies.
- **Long meetings break things short tests never see.** The stress tier (4-hour meeting, 2-hour soak, crashes,
  outages, full disk) found 26 weak spots, every product bug among them fixed. Measuring memory and speed on a Mac is
  its own skill (footprint, not RSS; floors, not trend lines; heat; sleep).
- **Romanian first, but not only.** Next ideas are language per mic, auto Romanian/English, translated captions and
  noise removal, all off by default (#72–#75). fish.audio could be a second cloud transcription option once it is
  measured on Romanian; it offers no local speech-to-text.

## Keeping this folder useful

- Write down a finding when it is made: the number, where it was measured, and the issue or file that has the detail.
- Correct, don't append: when something here stops being true, change it and say when.
- Never put private recordings, transcripts or keys here (`CLAUDE.md`, `TESTING.md` §2).
