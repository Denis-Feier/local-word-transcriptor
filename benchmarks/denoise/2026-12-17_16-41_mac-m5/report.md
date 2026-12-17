# Noise removal before transcription (#75): 2026-12-17_16-41_mac-m5

Measured on 2026-12-17 with Live Transcriber 1.0.1 (5a4ab72, uncommitted changes).

**Computer:** macOS 27.2.1 (build 26B131, Darwin 27.2.0, arm64), Apple M5 × 10, 24 GB RAM, GPU Apple M5 (10 cores), on battery (67 %); Node v24.21.0.
**Cleaning:** DeepFilterNet 3 through its own command-line build, deep-filter 0.5.6 (deep-filter-0.5.6-aarch64-apple-darwin), delay compensated.
- DeepFilterNet 3: 225 files, 35.3 min of audio in 207.1 s: 10× real time in one deep-filter process (98 ms per second of audio; its model load not counted).
- DeepFilterNet 3, at most 12 dB less: 225 files, 35.3 min of audio in 189.8 s: 11× real time in one deep-filter process (90 ms per second of audio; its model load not counted).

## Gate G75: FAIL

Passes when, for every model, noise at 10 dB SNR loses at least a third of its word error rate, the 100 clean clips rise by at most 0.5 points, and another person talking gets some gain. Word error rate with diacritics ignored, as the benchmark suite's robustness stage.

**DeepFilterNet 3: fail**

- NVIDIA Canary 1B v2: noise at 10 dB 20.1 % → 34.9 % (+74 %, needs −33 %) ✖; clean 5.57 % → 6.58 % (+1.01 points, at most +0.5) ✖; another person 12.4 % → 21.0 % (+70 %) ✖
- Parakeet Ultra 0.6B: noise at 10 dB 27.1 % → 40.5 % (+50 %, needs −33 %) ✖; clean 9.68 % → 11.01 % (+1.32 points, at most +0.5) ✖; another person 10.4 % → 19.7 % (+90 %) ✖

**DeepFilterNet 3, at most 12 dB less: fail**

- NVIDIA Canary 1B v2: noise at 10 dB 20.1 % → 17.9 % (−11 %, needs −33 %) ✖; clean 5.57 % → 5.80 % (+0.23 points, at most +0.5) ✔; another person 12.4 % → 14.0 % (+13 %) ✖
- Parakeet Ultra 0.6B: noise at 10 dB 27.1 % → 25.3 % (−7 %, needs −33 %) ✖; clean 9.68 % → 10.28 % (+0.59 points, at most +0.5) ✖; another person 10.4 % → 12.2 % (+17 %) ✖

## Word error rate per condition

Diacritics ignored; the change against the same files before cleaning in brackets. Each condition is applied to the same 25 clips, whose clean rate is the "clean, the same clips" row.

### NVIDIA Canary 1B v2

| Condition | Clips | Before | DeepFilterNet 3 | DeepFilterNet 3, at most 12 dB less |
|---|---|---|---|---|
| clean | 100 | 5.57 % | 6.58 % (+1.01) | 5.80 % (+0.23) |
| clean, the same clips as below | 25 | 5.20 % | 6.27 % (+1.08) | 5.20 % (±0.00) |
| noise, SNR 20 dB | 25 | 8.78 % | 10.39 % (+1.61) | 7.71 % (−1.08) |
| noise, SNR 10 dB | 25 | 20.07 % | 34.95 % (+14.87) | 17.92 % (−2.15) |
| quiet speaker, −20 dB | 25 | 5.20 % | 8.78 % (+3.58) | 7.89 % (+2.69) |
| mic across the room | 25 | 8.42 % | 10.75 % (+2.33) | 8.96 % (+0.54) |
| another person talking, 10 dB quieter | 25 | 12.37 % | 20.97 % (+8.60) | 13.98 % (+1.61) |

With diacritics, clean: before 5.98 %, DeepFilterNet 3 6.90 %, DeepFilterNet 3, at most 12 dB less 6.17 %.

### Parakeet Ultra 0.6B

| Condition | Clips | Before | DeepFilterNet 3 | DeepFilterNet 3, at most 12 dB less |
|---|---|---|---|---|
| clean | 100 | 9.68 % | 11.01 % (+1.32) | 10.28 % (+0.59) |
| clean, the same clips as below | 25 | 8.24 % | 8.96 % (+0.72) | 8.78 % (+0.54) |
| noise, SNR 20 dB | 25 | 12.72 % | 14.87 % (+2.15) | 12.37 % (−0.36) |
| noise, SNR 10 dB | 25 | 27.06 % | 40.50 % (+13.44) | 25.27 % (−1.79) |
| quiet speaker, −20 dB | 25 | 7.71 % | 12.72 % (+5.02) | 9.14 % (+1.43) |
| mic across the room | 25 | 8.78 % | 13.62 % (+4.84) | 8.42 % (−0.36) |
| another person talking, 10 dB quieter | 25 | 10.39 % | 19.71 % (+9.32) | 12.19 % (+1.79) |

With diacritics, clean: before 10.00 %, DeepFilterNet 3 11.24 %, DeepFilterNet 3, at most 12 dB less 10.51 %.

## How it was measured

- **Audio:** FLEURS Romanian test (google/fleurs ro_ro, CC-BY-4.0). The 100 clips of the benchmark suite's accuracy stage as they are, and its 25 robustness clips under each condition: white noise at 20 and 10 dB SNR, a quiet speaker (−20 dB), a mic across the room, and, new here, another person talking 10 dB under the speech (other FLEURS sentences, read by a voice pitched at least 20 % apart, repeated to cover the clip). Written as 16 kHz 16-bit WAVs; the models transcribe the same files before and after.
- **Cleaning:** every file through deep-filter as a whole, which resamples to DeepFilterNet's 48 kHz and back. DeepFilterNet 3: `deep-filter --compensate-delay -o <out> <files>`; DeepFilterNet 3, at most 12 dB less: `deep-filter --compensate-delay --atten-lim-db 12 -o <out> <files>`.
- **Transcribing:** each file as one sentence through the app's own Transcriber, no prompt, as the benchmark suite does.
- **If it passes:** a setting, off by default, that cleans each finished sentence before the final pass. Never before voice detection: the voice detector, the crosstalk gate and the speaker profiles of #78 keep hearing the raw audio, so no calibration has to be redone. Its delay must be measured in the live path, and the stress tier's delay checks must still pass.
