# Benchmark: 2026-12-25_17-30_mac-m5

Measured on 2026-12-25 with Live Transcriber 1.1.0 (f9326e7).

**Computer:** macOS 27.2.1 (build 26B131, Darwin 27.2.0, arm64), Apple M5 × 10, 24 GB RAM, GPU Apple M5 (10 cores), on AC (100 %); Node v24.21.0.
**Compute devices seen by transcribe.cpp:** MTL0 (Apple M5), 17.8 GB; CPU (Apple M5), 24 GB.

**Run:** 11 models, 1 at a time, budget 60 min, took 34 min. 883 FLEURS Romanian clips available; stages sized per model to fit the budget (⏱ = a stage stopped at the deadline, so that model's numbers cover fewer clips).

## Accuracy and speed (FLEURS Romanian, read speech)

| # | Model | Runs on | WER (with diacritics) | WER (diacritics ignored) | WER (no digits) | Clips | Speed | Per sentence | Load |
|---|---|---|---|---|---|---|---|---|---|
| 1 | NVIDIA Canary 1B v2 | GPU (Metal) | 6.03 % | 5.62 % | 5.39 % | 100 | 54× real-time | 178 ms (max 284) | 0.1 s, +125 MB |
| 2 | Jackrabbit 110M Romanian (Surogate) | GPU (MPS) | 7.77 % | 7.58 % | 6.03 % | 100 | 27× real-time | 349 ms (max 579) | 7.8 s, +39 MB |
| 3 | TranscribePsy2 0.6B (Tether) | GPU (Metal) | 9.09 % | 8.68 % | 7.74 % | 100 | 106× real-time | 90 ms (max 152) | 0.2 s, +257 MB |
| 4 | Parakeet Ultra 0.6B | GPU (Metal) | 10.00 % | 9.68 % | 8.80 % | 100 | 107× real-time | 89 ms (max 156) | 0.2 s, +252 MB |
| 5 | Orukeet 0.6B | GPU (Metal) | 10.14 % | 9.82 % | 8.48 % | 100 | 97× real-time | 99 ms (max 155) | 0.2 s, +252 MB |
| 6 | Parakeet Redux (Moondream) | CPU | 11.42 % | 10.96 % | 10.35 % | 100 | 41× real-time | 234 ms (max 382) | 2.0 s, +6 MB |
| 7 | Whisper large-v3 turbo | GPU (Metal) | 12.43 % | 9.18 % | 8.75 % | 100 | 13× real-time | 718 ms (max 863) | 0.5 s, +37 MB |
| 8 | Parakeet Romanian 110M (Politehnica) | GPU (Metal) | 12.47 % | 11.83 % | 8.59 % | 100 | 287× real-time | 33 ms (max 57) | 0.1 s, +149 MB |
| 9 | Apple on-device dictation (macOS) | the chip macOS picks | 16.72 % | 16.40 % | 15.90 % | 100 | 60× real-time | 160 ms (max 331) | 0.3 s, +37 MB |
| 10 | Qwen3-ASR 1.7B (Alibaba) | GPU (Metal) | 20.37 % | 18.14 % | 17.08 % | 100 | 11× real-time | 901 ms (max 1534) | 0.4 s, +158 MB |
| 11 | Qwen3-ASR 0.6B (Alibaba) | GPU (Metal) | 37.32 % | 34.86 % | 33.88 % | 100 | 21× real-time | 461 ms (max 769) | 0.3 s, +159 MB |

Speed by sentence length (ms per sentence; × = times faster than real time):

| Model | 0–6 s | 6–10 s | 10–15 s | 15+ s | ~20 s joined | ~40 s joined |
|---|---|---|---|---|---|---|
| NVIDIA Canary 1B v2 | 108 ms (47×), n=8 | 149 ms (53×), n=49 | 222 ms (54×), n=40 | 268 ms (59×), n=3 | 445 ms (59×), WER 1.8 % | 771 ms (58×), WER 5.6 % |
| TranscribePsy2 0.6B (Tether) | 57 ms (89×), n=8 | 75 ms (105×), n=49 | 112 ms (107×), n=40 | 134 ms (119×), n=3 | 235 ms (112×), WER 6.1 % | 438 ms (102×), WER 7.0 % |
| Jackrabbit 110M Romanian (Surogate) | 202 ms (25×), n=8 | 293 ms (27×), n=49 | 430 ms (28×), n=40 | 558 ms (29×), n=3 | 1035 ms (25×), WER 2.8 % | 1601 ms (28×), WER 6.0 % |
| Parakeet Ultra 0.6B | 56 ms (91×), n=8 | 74 ms (107×), n=49 | 111 ms (109×), n=40 | 143 ms (112×), n=3 | 276 ms (95×), WER 7.4 % | 489 ms (91×), WER 9.1 % |
| Orukeet 0.6B | 62 ms (83×), n=8 | 82 ms (96×), n=49 | 123 ms (98×), n=40 | 151 ms (106×), n=3 | 273 ms (96×), WER 8.7 % | 451 ms (99×), WER 8.8 % |
| Parakeet Redux (Moondream) | 141 ms (36×), n=8 | 198 ms (40×), n=49 | 287 ms (42×), n=40 | 370 ms (43×), n=3 | 591 ms (44×), WER 6.8 % | 1054 ms (42×), WER 10.4 % |
| Whisper large-v3 turbo | 648 ms (8×), n=8 | 694 ms (11×), n=49 | 757 ms (16×), n=40 | 792 ms (20×), n=3 | 1165 ms (23×), WER 8.5 % | 1849 ms (24×), WER 5.3 % |
| Parakeet Romanian 110M (Politehnica) | 22 ms (232×), n=8 | 29 ms (276×), n=49 | 40 ms (300×), n=40 | 52 ms (309×), n=3 | 83 ms (317×), WER 13.1 % | 164 ms (272×), WER 7.3 % |
| Apple on-device dictation (macOS) | 78 ms (65×), n=8 | 123 ms (64×), n=49 | 209 ms (58×), n=40 | 306 ms (52×), n=3 | 389 ms (67×), WER 14.0 % | 603 ms (74×), WER 13.7 % |
| Qwen3-ASR 1.7B (Alibaba) | 497 ms (10×), n=8 | 760 ms (10×), n=49 | 1119 ms (11×), n=40 | 1390 ms (11×), n=3 | 2575 ms (10×), WER 22.1 % | 4575 ms (10×), WER 18.3 % |
| Qwen3-ASR 0.6B (Alibaba) | 256 ms (20×), n=8 | 389 ms (20×), n=49 | 573 ms (21×), n=40 | 698 ms (23×), n=3 | 1105 ms (24×), WER 41.3 % | 2031 ms (22×), WER 33.7 % |

## Live text: how much it rewrites itself (#27)

Each sentence replayed on the app's live-guess schedule (first guess at 0.6 s, then every 0.5 s or twice the model's own time, while it is free). *Erasure*: words shown and then taken back, per word of the final line (0 = never). *Coverage*: words of the final line already on screen when it arrived. *Raw*: the model's guesses as written; *steady*: with Steady live text (the default).

| Model | Sentences | Guesses / sentence | Erasure raw | Erasure steady | Rewrites raw | Rewrites steady | Coverage raw | Coverage steady | First words raw | First words steady | Final after pause |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Apple on-device dictation (macOS) | 40 | 19.2 | 0.35 | 0.04 | 19 % | 1 % | 100 % | 91 % | 1.1 s | 2.1 s | 180 ms |
| Jackrabbit 110M Romanian (Surogate) | 40 | 17.7 | 1.17 | 0.10 | 37 % | 3 % | 99 % | 82 % | 1.2 s | 1.9 s | 408 ms |
| Qwen3-ASR 1.7B (Alibaba) | 40 | 6.1 | 1.27 | 0.22 | 53 % | 10 % | 92 % | 57 % | 2.1 s | 4.3 s | 1322 ms |
| NVIDIA Canary 1B v2 | 40 | 19.2 | 1.94 | 0.22 | 51 % | 6 % | 99 % | 68 % | 0.6 s | 2.2 s | 222 ms |
| Whisper large-v3 turbo | 40 | 6.6 | 1.43 | 0.22 | 50 % | 6 % | 97 % | 70 % | 2.1 s | 3.5 s | 836 ms |
| TranscribePsy2 0.6B (Tether) | 40 | 19.2 | 1.73 | 0.26 | 52 % | 6 % | 99 % | 69 % | 1.1 s | 2.1 s | 112 ms |
| Parakeet Romanian 110M (Politehnica) | 40 | 19.2 | 1.92 | 0.28 | 48 % | 4 % | 100 % | 89 % | 1.1 s | 1.6 s | 35 ms |
| Orukeet 0.6B | 40 | 19.2 | 1.87 | 0.29 | 55 % | 6 % | 99 % | 73 % | 1.1 s | 2.6 s | 117 ms |
| Qwen3-ASR 0.6B (Alibaba) | 40 | 14.6 | 4.41 | 0.38 | 74 % | 15 % | 90 % | 43 % | 0.9 s | 2.4 s | 615 ms |
| Parakeet Ultra 0.6B | 40 | 19.2 | 2.35 | 0.39 | 53 % | 6 % | 99 % | 79 % | 1.1 s | 2.1 s | 115 ms |
| Parakeet Redux (Moondream) | 40 | 19.0 | 2.04 | 0.42 | 54 % | 7 % | 99 % | 77 % | 1.2 s | 2.2 s | 300 ms |

## Noise, a quiet speaker, a mic across the room

Word error rate (diacritics ignored) on the same clips, clean and with each condition added; in brackets the change against clean.

| Model | Clips | clean | noise, SNR 20 dB | noise, SNR 10 dB | quiet speaker, −20 dB | mic across the room |
|---|---|---|---|---|---|---|
| NVIDIA Canary 1B v2 | 25 | 5.2 % | 8.8 % (+3.6) | 19.7 % (+14.5) | 5.4 % (+0.2) | 8.2 % (+3.0) |
| TranscribePsy2 0.6B (Tether) | 25 | 7.9 % | 11.1 % (+3.2) | 20.3 % (+12.4) | 7.5 % (-0.4) | 8.1 % (+0.2) |
| Jackrabbit 110M Romanian (Surogate) | 25 | 4.5 % | 8.6 % (+4.1) | 12.2 % (+7.7) | 6.5 % (+2.0) | 7.7 % (+3.2) |
| Parakeet Ultra 0.6B | 25 | 8.2 % | 12.7 % (+4.5) | 27.2 % (+19.0) | 7.9 % (-0.4) | 8.8 % (+0.5) |
| Orukeet 0.6B | 25 | 9.5 % | 14.0 % (+4.5) | 31.9 % (+22.4) | 9.1 % (-0.4) | 10.2 % (+0.7) |
| Parakeet Redux (Moondream) | 25 | 10.2 % | 12.5 % (+2.3) | 22.6 % (+12.4) | 10.0 % (-0.2) | 13.8 % (+3.6) |
| Whisper large-v3 turbo | 25 | 9.3 % | 11.1 % (+1.8) | 31.4 % (+22.0) | 9.1 % (-0.2) | 11.5 % (+2.2) |
| Parakeet Romanian 110M (Politehnica) | 25 | 7.9 % | 9.5 % (+1.6) | 17.9 % (+10.0) | 8.2 % (+0.4) | 9.7 % (+1.8) |
| Apple on-device dictation (macOS) | 25 | 14.9 % | 24.9 % (+10.0) | 52.9 % (+38.0) | 20.6 % (+5.7) | 28.3 % (+13.4) |
| Qwen3-ASR 1.7B (Alibaba) | 25 | 18.1 % | 26.9 % (+8.8) | 51.1 % (+33.0) | 18.3 % (+0.2) | 23.5 % (+5.4) |
| Qwen3-ASR 0.6B (Alibaba) | 25 | 35.8 % | 43.0 % (+7.2) | 63.6 % (+27.8) | 36.9 % (+1.1) | 38.7 % (+2.9) |

## Silence and noise alone

Nothing is said; every word written is invented (a hallucination). The app drops some known ones; these are what is left.

| Model | 3 s of silence | 10 s of silence | 5 s of an empty room (−50 dBFS) | 5 s of a fan by the mic (−30 dBFS) |
|---|---|---|---|---|
| NVIDIA Canary 1B v2 | nothing, 58 ms | nothing, 91 ms | nothing, 64 ms | nothing, 63 ms |
| TranscribePsy2 0.6B (Tether) | nothing, 40 ms | nothing, 69 ms | nothing, 46 ms | nothing, 45 ms |
| Jackrabbit 110M Romanian (Surogate) | nothing, 122 ms | nothing, 278 ms | nothing, 181 ms | nothing, 182 ms |
| Parakeet Ultra 0.6B | nothing, 39 ms | nothing, 71 ms | nothing, 45 ms | nothing, 45 ms |
| Orukeet 0.6B | nothing, 44 ms | nothing, 71 ms | nothing, 49 ms | nothing, 55 ms |
| Parakeet Redux (Moondream) | nothing, 106 ms | nothing, 205 ms | nothing, 108 ms | nothing, 120 ms |
| Whisper large-v3 turbo | nothing, 628 ms | nothing, 688 ms | nothing, 658 ms | 1 words, 606 ms: “Mersi.” |
| Parakeet Romanian 110M (Politehnica) | nothing, 24 ms | nothing, 37 ms | nothing, 26 ms | nothing, 23 ms |
| Apple on-device dictation (macOS) | nothing, 55 ms | nothing, 136 ms | nothing, 68 ms | 1 words, 68 ms: “Da” |
| Qwen3-ASR 1.7B (Alibaba) | 2 words, 239 ms: “într-o zi.” | 20 words, 954 ms: “Într-o zi, când erau într-o casă, au fost văzuți de un bărbat care era într-o casă de la opusul lor.” | 2 words, 233 ms: “într-o zi.” | 3 words, 286 ms: “într-o zi caldă.” |
| Qwen3-ASR 0.6B (Alibaba) | 1 words, 104 ms: “Pentru.” | 1 words, 617 ms: “„” | 1 words, 94 ms: “#” | nothing, 84 ms |

## How it was measured

- Audio: the FLEURS Romanian test set (Google, CC-BY-4.0), a fixed selection spread evenly over the 883 clips; the same selection on every computer. Noise, the quiet speaker, the room and the silences are synthetic and seeded.
- Word error rate: corpus level (all errors / all reference words), lowercased, punctuation removed. "With diacritics" counts "sa" for "să" as an error. "No digits" leaves out the sentences whose reference has digits (a model that writes "o sută" for "100" is not penalised).
- Speed: the model's own time per sentence, on the device shown, after a warm-up; load is the time to ready and the memory this process grew by (a Python model's own memory is not counted).
- Everything goes through the app's own transcriber, so a number here is what the app gets.
- Raw data: `run.json` next to this report, with every clip's text per model.
