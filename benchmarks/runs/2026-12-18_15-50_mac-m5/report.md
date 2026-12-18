# Benchmark: 2026-12-18_15-50_mac-m5

Measured on 2026-12-18 with Live Transcriber 1.0.1 (1f2f686).

**Computer:** macOS 27.2.1 (build 26B131, Darwin 27.2.0, arm64), Apple M5 × 10, 24 GB RAM, GPU Apple M5 (10 cores), on AC (100 %); Node v24.21.0.
**Compute devices seen by transcribe.cpp:** MTL0 (Apple M5), 17.8 GB; CPU (Apple M5), 24 GB.

**Run:** 4 models, 1 at a time, budget 60 min, took 16 min. 883 FLEURS Romanian clips available; stages sized per model to fit the budget (⏱ = a stage stopped at the deadline, so that model's numbers cover fewer clips).

## Accuracy and speed (FLEURS Romanian, read speech)

| # | Model | Runs on | WER (with diacritics) | WER (diacritics ignored) | WER (no digits) | Clips | Speed | Per sentence | Load |
|---|---|---|---|---|---|---|---|---|---|
| 1 | NVIDIA Canary 1B v2 | GPU (Metal) | 5.98 % | 5.57 % | 5.34 % | 100 | 54× real-time | 176 ms (max 278) | 0.2 s, +113 MB |
| 2 | Parakeet Ultra 0.6B | GPU (Metal) | 10.00 % | 9.68 % | 8.80 % | 100 | 91× real-time | 105 ms (max 197) | 0.2 s, +239 MB |
| 3 | Qwen3-ASR 1.7B (Alibaba) | GPU (Metal) | 20.37 % | 18.14 % | 17.08 % | 100 | 9× real-time | 1062 ms (max 2691) | 0.8 s, +143 MB |
| 4 | Qwen3-ASR 0.6B (Alibaba) | GPU (Metal) | 37.32 % | 34.86 % | 33.88 % | 100 | 20× real-time | 489 ms (max 826) | 0.3 s, +143 MB |

Speed by sentence length (ms per sentence; × = times faster than real time):

| Model | 0–6 s | 6–10 s | 10–15 s | 15+ s | ~20 s joined | ~40 s joined |
|---|---|---|---|---|---|---|
| NVIDIA Canary 1B v2 | 109 ms (46×), n=8 | 147 ms (54×), n=49 | 220 ms (55×), n=40 | 262 ms (61×), n=3 | 455 ms (58×), WER 1.8 % | 784 ms (57×), WER 4.9 % |
| Parakeet Ultra 0.6B | 64 ms (80×), n=8 | 86 ms (91×), n=49 | 132 ms (91×), n=40 | 157 ms (102×), n=3 | 313 ms (84×), WER 7.4 % | 589 ms (76×), WER 9.1 % |
| Qwen3-ASR 1.7B (Alibaba) | 580 ms (9×), n=8 | 880 ms (9×), n=49 | 1352 ms (9×), n=40 | 1481 ms (11×), n=3 | 2762 ms (9×), WER 22.1 % | 4890 ms (9×), WER 18.3 % |
| Qwen3-ASR 0.6B (Alibaba) | 275 ms (18×), n=8 | 409 ms (19×), n=49 | 611 ms (20×), n=40 | 743 ms (21×), n=3 | 1260 ms (21×), WER 41.3 % | 2305 ms (19×), WER 33.7 % |

## Live text: how much it rewrites itself (#27)

Each sentence replayed on the app's live-guess schedule (first guess at 0.6 s, then every 0.5 s or twice the model's own time, while it is free). *Erasure*: words shown and then taken back, per word of the final line (0 = never). *Coverage*: words of the final line already on screen when it arrived. *Raw*: the model's guesses as written; *steady*: with Steady live text (the default).

| Model | Sentences | Guesses / sentence | Erasure raw | Erasure steady | Rewrites raw | Rewrites steady | Coverage raw | Coverage steady | First words raw | First words steady | Final after pause |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Qwen3-ASR 1.7B (Alibaba) | 40 | 5.7 | 1.22 | 0.22 | 52 % | 11 % | 90 % | 57 % | 2.2 s | 4.4 s | 1326 ms |
| NVIDIA Canary 1B v2 | 40 | 19.2 | 2.07 | 0.28 | 50 % | 6 % | 99 % | 73 % | 0.6 s | 2.2 s | 222 ms |
| Parakeet Ultra 0.6B | 40 | 19.2 | 2.34 | 0.39 | 53 % | 6 % | 99 % | 79 % | 1.1 s | 2.1 s | 134 ms |
| Qwen3-ASR 0.6B (Alibaba) | 40 | 13.6 | 3.78 | 0.44 | 71 % | 14 % | 90 % | 52 % | 1.0 s | 2.6 s | 705 ms |

## Noise, a quiet speaker, a mic across the room

Word error rate (diacritics ignored) on the same clips, clean and with each condition added; in brackets the change against clean.

| Model | Clips | clean | noise, SNR 20 dB | noise, SNR 10 dB | quiet speaker, −20 dB | mic across the room |
|---|---|---|---|---|---|---|
| NVIDIA Canary 1B v2 | 25 | 5.2 % | 8.8 % (+3.6) | 20.1 % (+14.9) | 5.2 % (+0.0) | 8.4 % (+3.2) |
| Parakeet Ultra 0.6B | 25 | 8.2 % | 12.7 % (+4.5) | 27.2 % (+19.0) | 7.9 % (-0.4) | 8.8 % (+0.5) |
| Qwen3-ASR 1.7B (Alibaba) | 25 | 18.1 % | 26.9 % (+8.8) | 51.1 % (+33.0) | 18.3 % (+0.2) | 23.5 % (+5.4) |
| Qwen3-ASR 0.6B (Alibaba) | 25 | 35.8 % | 43.0 % (+7.2) | 63.6 % (+27.8) | 36.9 % (+1.1) | 38.7 % (+2.9) |

## Silence and noise alone

Nothing is said; every word written is invented (a hallucination). The app drops some known ones; these are what is left.

| Model | 3 s of silence | 10 s of silence | 5 s of an empty room (−50 dBFS) | 5 s of a fan by the mic (−30 dBFS) |
|---|---|---|---|---|
| NVIDIA Canary 1B v2 | nothing, 63 ms | nothing, 96 ms | nothing, 73 ms | nothing, 73 ms |
| Parakeet Ultra 0.6B | nothing, 47 ms | nothing, 89 ms | nothing, 56 ms | nothing, 56 ms |
| Qwen3-ASR 1.7B (Alibaba) | 2 words, 245 ms: “într-o zi.” | 20 words, 1033 ms: “Într-o zi, când erau într-o casă, au fost văzuți de un bărbat care era într-o casă de la opusul lor.” | 2 words, 252 ms: “într-o zi.” | 3 words, 310 ms: “într-o zi caldă.” |
| Qwen3-ASR 0.6B (Alibaba) | 1 words, 113 ms: “Pentru.” | 1 words, 704 ms: “„” | 1 words, 103 ms: “#” | nothing, 91 ms |

## How it was measured

- Audio: the FLEURS Romanian test set (Google, CC-BY-4.0), a fixed selection spread evenly over the 883 clips; the same selection on every computer. Noise, the quiet speaker, the room and the silences are synthetic and seeded.
- Word error rate: corpus level (all errors / all reference words), lowercased, punctuation removed. "With diacritics" counts "sa" for "să" as an error. "No digits" leaves out the sentences whose reference has digits (a model that writes "o sută" for "100" is not penalised).
- Speed: the model's own time per sentence, on the device shown, after a warm-up; load is the time to ready and the memory this process grew by (a Python model's own memory is not counted).
- Everything goes through the app's own transcriber, so a number here is what the app gets.
- Raw data: `run.json` next to this report, with every clip's text per model.
