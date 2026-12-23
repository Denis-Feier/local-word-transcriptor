# Benchmark: 2026-12-22_19-44_darwin

Measured on 2026-12-22 with Live Transcriber 1.0.1 (3888ca8, uncommitted changes).

**Computer:** macOS 27.2.1 (build 26B131, Darwin 27.2.0, arm64), Apple M5 × 10, 24 GB RAM, GPU Apple M5 (10 cores), on AC (100 %); Node v24.21.0.
**Compute devices seen by transcribe.cpp:** MTL0 (Apple M5), 17.8 GB; CPU (Apple M5), 24 GB.

**Run:** 3 models, 1 at a time, budget 60 min, took 10 min. 883 FLEURS Romanian clips available; stages sized per model to fit the budget (⏱ = a stage stopped at the deadline, so that model's numbers cover fewer clips).

## Accuracy and speed (FLEURS Romanian, read speech)

| # | Model | Runs on | WER (with diacritics) | WER (diacritics ignored) | WER (no digits) | Clips | Speed | Per sentence | Load |
|---|---|---|---|---|---|---|---|---|---|
| 1 | NVIDIA Canary 1B v2 | GPU (Metal) | 5.98 % | 5.57 % | 5.34 % | 100 | 54× real-time | 176 ms (max 277) | 0.4 s, +109 MB |
| 2 | TranscribePsy2 0.6B (Tether) | GPU (Metal) | 9.18 % | 8.82 % | 7.90 % | 100 | 22× real-time | 425 ms (max 1347) | 0.6 s, +235 MB |
| 3 | Parakeet Ultra 0.6B | GPU (Metal) | 10.00 % | 9.68 % | 8.80 % | 100 | 17× real-time | 566 ms (max 1510) | 0.8 s, +75 MB |

Speed by sentence length (ms per sentence; × = times faster than real time):

| Model | 0–6 s | 6–10 s | 10–15 s | 15+ s | ~20 s joined | ~40 s joined |
|---|---|---|---|---|---|---|
| NVIDIA Canary 1B v2 | 110 ms (46×), n=8 | 147 ms (53×), n=49 | 219 ms (55×), n=40 | 265 ms (60×), n=3 | 464 ms (57×), WER 1.8 % | 796 ms (56×), WER 4.9 % |
| Parakeet Ultra 0.6B | 322 ms (16×), n=8 | 471 ms (17×), n=49 | 703 ms (17×), n=40 | 935 ms (17×), n=3 | 906 ms (29×), WER 7.4 % | 1764 ms (25×), WER 9.1 % |
| TranscribePsy2 0.6B (Tether) | 226 ms (23×), n=8 | 341 ms (23×), n=49 | 541 ms (22×), n=40 | 781 ms (20×), n=3 | 942 ms (28×), WER 6.1 % | 1682 ms (26×), WER 7.0 % |

## Live text: how much it rewrites itself (#27)

Each sentence replayed on the app's live-guess schedule (first guess at 0.6 s, then every 0.5 s or twice the model's own time, while it is free). *Erasure*: words shown and then taken back, per word of the final line (0 = never). *Coverage*: words of the final line already on screen when it arrived. *Raw*: the model's guesses as written; *steady*: with Steady live text (the default).

| Model | Sentences | Guesses / sentence | Erasure raw | Erasure steady | Rewrites raw | Rewrites steady | Coverage raw | Coverage steady | First words raw | First words steady | Final after pause |
|---|---|---|---|---|---|---|---|---|---|---|---|
| TranscribePsy2 0.6B (Tether) | 40 | 12.8 | 1.17 | 0.27 | 49 % | 6 % | 98 % | 82 % | 1.1 s | 2.7 s | 666 ms |
| NVIDIA Canary 1B v2 | 40 | 19.2 | 2.07 | 0.28 | 50 % | 6 % | 99 % | 73 % | 0.6 s | 2.2 s | 228 ms |
| Parakeet Ultra 0.6B | 40 | 14.3 | 1.92 | 0.32 | 56 % | 7 % | 98 % | 71 % | 1.1 s | 2.8 s | 497 ms |

## Noise, a quiet speaker, a mic across the room

Word error rate (diacritics ignored) on the same clips, clean and with each condition added; in brackets the change against clean.

| Model | Clips | clean | noise, SNR 20 dB | noise, SNR 10 dB | quiet speaker, −20 dB | mic across the room |
|---|---|---|---|---|---|---|
| NVIDIA Canary 1B v2 | 25 | 5.2 % | 8.8 % (+3.6) | 20.1 % (+14.9) | 5.2 % (+0.0) | 8.4 % (+3.2) |
| Parakeet Ultra 0.6B | 25 | 8.2 % | 12.7 % (+4.5) | 27.2 % (+19.0) | 7.9 % (-0.4) | 8.8 % (+0.5) |
| TranscribePsy2 0.6B (Tether) | 25 | 8.1 % | 11.1 % (+3.0) | 20.3 % (+12.2) | 7.3 % (-0.7) | 8.1 % (+0.0) |

## Silence and noise alone

Nothing is said; every word written is invented (a hallucination). The app drops some known ones; these are what is left.

| Model | 3 s of silence | 10 s of silence | 5 s of an empty room (−50 dBFS) | 5 s of a fan by the mic (−30 dBFS) |
|---|---|---|---|---|
| NVIDIA Canary 1B v2 | nothing, 64 ms | nothing, 98 ms | nothing, 74 ms | nothing, 74 ms |
| Parakeet Ultra 0.6B | nothing, 73 ms | nothing, 91 ms | nothing, 170 ms | nothing, 70 ms |
| TranscribePsy2 0.6B (Tether) | nothing, 94 ms | nothing, 132 ms | nothing, 188 ms | nothing, 101 ms |

## How it was measured

- Audio: the FLEURS Romanian test set (Google, CC-BY-4.0), a fixed selection spread evenly over the 883 clips; the same selection on every computer. Noise, the quiet speaker, the room and the silences are synthetic and seeded.
- Word error rate: corpus level (all errors / all reference words), lowercased, punctuation removed. "With diacritics" counts "sa" for "să" as an error. "No digits" leaves out the sentences whose reference has digits (a model that writes "o sută" for "100" is not penalised).
- Speed: the model's own time per sentence, on the device shown, after a warm-up; load is the time to ready and the memory this process grew by (a Python model's own memory is not counted).
- Everything goes through the app's own transcriber, so a number here is what the app gets.
- Raw data: `run.json` next to this report, with every clip's text per model.
