# Noise removal before transcription (#75): 2026-12-22_20-32_mac-m5

Measured on 2026-12-22 with Live Transcriber 1.0.1 (561fe60, uncommitted changes).

**Computer:** macOS 27.2.1 (build 26B131, Darwin 27.2.0, arm64), Apple M5 × 10, 24 GB RAM, GPU Apple M5 (10 cores), on AC (100 %); Node v24.21.0.
**Cleaning:** DeepFilterNet 3 through its own command-line build, deep-filter 0.5.6 (deep-filter-0.5.6-aarch64-apple-darwin), delay compensated.
And sherpa-onnx's denoisers through sherpa-onnx-node 2.0.1, the runtime the app already ships for its voice detector, on one thread of the CPU: dpdfnet8.onnx, gtcrn_simple.onnx, sherpa-onnx-voxlock-int8.tar.bz2 from its speech-enhancement-models release.
- DeepFilterNet 3: 225 files, 35.3 min of audio in 305.6 s: 7× real time in one deep-filter process (144 ms per second of audio; its model load not counted).
- DeepFilterNet 3, at most 12 dB less: 225 files, 35.3 min of audio in 305.3 s: 7× real time in one deep-filter process (144 ms per second of audio; its model load not counted).
- DPDFNet-8: 225 files, 35.3 min of audio in 1318.1 s: 2× real time in one sherpa-onnx process on one thread (622 ms per second of audio; its model load not counted).
- DPDFNet-8, at most 12 dB less: 225 files, 35.3 min of audio in 1220.7 s: 2× real time in one sherpa-onnx process on one thread (576 ms per second of audio; its model load not counted).
- GTCRN: 225 files, 35.3 min of audio in 162.4 s: 13× real time in one sherpa-onnx process on one thread (77 ms per second of audio; its model load not counted).
- VoxLock, the voice from the clip: 225 files, 35.3 min of audio in 1653.3 s: 1× real time in one sherpa-onnx process on one thread (780 ms per second of audio; its model load not counted).
- VoxLock, the voice from a clean recording: 225 files, 35.3 min of audio in 1591.7 s: 1× real time in one sherpa-onnx process on one thread (751 ms per second of audio; its model load not counted).

## Gate G75: FAIL

Passes when, for every model, noise at 10 dB SNR loses at least a third of its word error rate, the 100 clean clips rise by at most 0.5 points, and another person talking gets some gain. Word error rate with diacritics ignored, as the benchmark suite's robustness stage.

**DeepFilterNet 3: fail**

- NVIDIA Canary 1B v2: noise at 10 dB 20.1 % → 34.9 % (+74 %, needs −33 %) ✖; clean 5.57 % → 6.62 % (+1.05 points, at most +0.5) ✖; another person 12.4 % → 21.0 % (+70 %) ✖
- Parakeet Ultra 0.6B: noise at 10 dB 27.1 % → 40.5 % (+50 %, needs −33 %) ✖; clean 9.68 % → 11.10 % (+1.42 points, at most +0.5) ✖; another person 10.4 % → 19.7 % (+90 %) ✖

**DeepFilterNet 3, at most 12 dB less: fail**

- NVIDIA Canary 1B v2: noise at 10 dB 20.1 % → 17.9 % (−11 %, needs −33 %) ✖; clean 5.57 % → 5.76 % (+0.18 points, at most +0.5) ✔; another person 12.4 % → 14.0 % (+13 %) ✖
- Parakeet Ultra 0.6B: noise at 10 dB 27.1 % → 25.3 % (−7 %, needs −33 %) ✖; clean 9.68 % → 10.28 % (+0.59 points, at most +0.5) ✖; another person 10.4 % → 12.2 % (+17 %) ✖

**DPDFNet-8: fail**

- NVIDIA Canary 1B v2: noise at 10 dB 20.1 % → 24.0 % (+20 %, needs −33 %) ✖; clean 5.57 % → 7.08 % (+1.51 points, at most +0.5) ✖; another person 12.4 % → 13.1 % (+6 %) ✖
- Parakeet Ultra 0.6B: noise at 10 dB 27.1 % → 30.5 % (+13 %, needs −33 %) ✖; clean 9.68 % → 9.64 % (−0.05 points, at most +0.5) ✔; another person 10.4 % → 14.0 % (+34 %) ✖

**DPDFNet-8, at most 12 dB less: fail**

- NVIDIA Canary 1B v2: noise at 10 dB 20.1 % → 14.2 % (−29 %, needs −33 %) ✖; clean 5.57 % → 5.25 % (−0.32 points, at most +0.5) ✔; another person 12.4 % → 9.7 % (−22 %) ✔
- Parakeet Ultra 0.6B: noise at 10 dB 27.1 % → 21.3 % (−21 %, needs −33 %) ✖; clean 9.68 % → 9.27 % (−0.41 points, at most +0.5) ✔; another person 10.4 % → 9.9 % (−5 %) ✔

**GTCRN: fail**

- NVIDIA Canary 1B v2: noise at 10 dB 20.1 % → 34.4 % (+71 %, needs −33 %) ✖; clean 5.57 % → 6.72 % (+1.14 points, at most +0.5) ✖; another person 12.4 % → 14.9 % (+20 %) ✖
- Parakeet Ultra 0.6B: noise at 10 dB 27.1 % → 38.2 % (+41 %, needs −33 %) ✖; clean 9.68 % → 11.47 % (+1.78 points, at most +0.5) ✖; another person 10.4 % → 13.6 % (+31 %) ✖

**VoxLock, the voice from the clip: fail**

- NVIDIA Canary 1B v2: noise at 10 dB 20.1 % → 63.4 % (+216 %, needs −33 %) ✖; clean 5.57 % → 7.45 % (+1.87 points, at most +0.5) ✖; another person 12.4 % → 11.3 % (−9 %) ✔
- Parakeet Ultra 0.6B: noise at 10 dB 27.1 % → 59.5 % (+120 %, needs −33 %) ✖; clean 9.68 % → 10.14 % (+0.46 points, at most +0.5) ✔; another person 10.4 % → 10.9 % (+5 %) ✖

**VoxLock, the voice from a clean recording: fail**

- NVIDIA Canary 1B v2: noise at 10 dB 20.1 % → 36.2 % (+80 %, needs −33 %) ✖; clean 5.57 % → 7.45 % (+1.87 points, at most +0.5) ✖; another person 12.4 % → 10.0 % (−19 %) ✔
- Parakeet Ultra 0.6B: noise at 10 dB 27.1 % → 36.4 % (+34 %, needs −33 %) ✖; clean 9.68 % → 10.14 % (+0.46 points, at most +0.5) ✔; another person 10.4 % → 12.4 % (+19 %) ✖

## Word error rate per condition

Diacritics ignored; the change against the same files before cleaning in brackets. Each condition is applied to the same 25 clips, whose clean rate is the "clean, the same clips" row.

### NVIDIA Canary 1B v2

| Condition | Clips | Before | DeepFilterNet 3 | DeepFilterNet 3, at most 12 dB less | DPDFNet-8 | DPDFNet-8, at most 12 dB less | GTCRN | VoxLock, the voice from the clip | VoxLock, the voice from a clean recording |
|---|---|---|---|---|---|---|---|---|---|
| clean | 100 | 5.57 % | 6.62 % (+1.05) | 5.76 % (+0.18) | 7.08 % (+1.51) | 5.25 % (−0.32) | 6.72 % (+1.14) | 7.45 % (+1.87) | 7.45 % (+1.87) |
| clean, the same clips as below | 25 | 5.20 % | 6.27 % (+1.08) | 5.20 % (±0.00) | 5.91 % (+0.72) | 5.38 % (+0.18) | 5.73 % (+0.54) | 7.89 % (+2.69) | 7.89 % (+2.69) |
| noise, SNR 20 dB | 25 | 8.78 % | 10.39 % (+1.61) | 7.71 % (−1.08) | 10.04 % (+1.25) | 8.06 % (−0.72) | 11.47 % (+2.69) | 19.18 % (+10.39) | 12.72 % (+3.94) |
| noise, SNR 10 dB | 25 | 20.07 % | 34.95 % (+14.87) | 17.92 % (−2.15) | 24.01 % (+3.94) | 14.16 % (−5.91) | 34.41 % (+14.34) | 63.44 % (+43.37), 9 empty | 36.20 % (+16.13) |
| quiet speaker, −20 dB | 25 | 5.20 % | 8.78 % (+3.58) | 7.89 % (+2.69) | 6.45 % (+1.25) | 5.91 % (+0.72) | 6.63 % (+1.43) | 8.78 % (+3.58) | 9.32 % (+4.12) |
| mic across the room | 25 | 8.42 % | 10.75 % (+2.33) | 8.96 % (+0.54) | 11.65 % (+3.23) | 9.50 % (+1.08) | 8.42 % (±0.00) | 17.92 % (+9.50) | 23.30 % (+14.87), 1 empty |
| another person talking, 10 dB quieter | 25 | 12.37 % | 20.97 % (+8.60) | 13.98 % (+1.61) | 13.08 % (+0.72) | 9.68 % (−2.69) | 14.87 % (+2.51) | 11.29 % (−1.08) | 10.04 % (−2.33) |

With diacritics, clean: before 5.98 %, DeepFilterNet 3 6.94 %, DeepFilterNet 3, at most 12 dB less 6.12 %, DPDFNet-8 7.45 %, DPDFNet-8, at most 12 dB less 5.66 %, GTCRN 6.94 %, VoxLock, the voice from the clip 7.77 %, VoxLock, the voice from a clean recording 7.77 %.

### Parakeet Ultra 0.6B

| Condition | Clips | Before | DeepFilterNet 3 | DeepFilterNet 3, at most 12 dB less | DPDFNet-8 | DPDFNet-8, at most 12 dB less | GTCRN | VoxLock, the voice from the clip | VoxLock, the voice from a clean recording |
|---|---|---|---|---|---|---|---|---|---|
| clean | 100 | 9.68 % | 11.10 % (+1.42) | 10.28 % (+0.59) | 9.64 % (−0.05) | 9.27 % (−0.41) | 11.47 % (+1.78) | 10.14 % (+0.46) | 10.14 % (+0.46) |
| clean, the same clips as below | 25 | 8.24 % | 9.50 % (+1.25) | 8.78 % (+0.54) | 8.96 % (+0.72) | 8.24 % (±0.00) | 9.14 % (+0.90) | 9.86 % (+1.61) | 9.86 % (+1.61) |
| noise, SNR 20 dB | 25 | 12.72 % | 14.87 % (+2.15) | 12.37 % (−0.36) | 13.44 % (+0.72) | 11.29 % (−1.43) | 14.70 % (+1.97) | 19.53 % (+6.81) | 16.13 % (+3.41) |
| noise, SNR 10 dB | 25 | 27.06 % | 40.50 % (+13.44) | 25.27 % (−1.79) | 30.47 % (+3.41) | 21.33 % (−5.73) | 38.17 % (+11.11) | 59.50 % (+32.44), 3 empty | 36.38 % (+9.32) |
| quiet speaker, −20 dB | 25 | 7.71 % | 12.72 % (+5.02) | 9.14 % (+1.43) | 8.06 % (+0.36) | 7.71 % (±0.00) | 9.50 % (+1.79) | 10.57 % (+2.87) | 10.57 % (+2.87) |
| mic across the room | 25 | 8.78 % | 13.62 % (+4.84) | 8.42 % (−0.36) | 10.93 % (+2.15) | 8.78 % (±0.00) | 11.83 % (+3.05) | 15.95 % (+7.17) | 20.25 % (+11.47) |
| another person talking, 10 dB quieter | 25 | 10.39 % | 19.71 % (+9.32) | 12.19 % (+1.79) | 13.98 % (+3.58) | 9.86 % (−0.54) | 13.62 % (+3.23) | 10.93 % (+0.54) | 12.37 % (+1.97) |

With diacritics, clean: before 10.00 %, DeepFilterNet 3 11.33 %, DeepFilterNet 3, at most 12 dB less 10.55 %, DPDFNet-8 9.96 %, DPDFNet-8, at most 12 dB less 9.59 %, GTCRN 11.74 %, VoxLock, the voice from the clip 10.42 %, VoxLock, the voice from a clean recording 10.42 %.

## How it was measured

- **Audio:** FLEURS Romanian test (google/fleurs ro_ro, CC-BY-4.0). The 100 clips of the benchmark suite's accuracy stage as they are, and its 25 robustness clips under each condition: white noise at 20 and 10 dB SNR, a quiet speaker (−20 dB), a mic across the room, and, new here, another person talking 10 dB under the speech (other FLEURS sentences, read by a voice pitched at least 20 % apart, repeated to cover the clip). Written as 16 kHz 16-bit WAVs; the models transcribe the same files before and after.
- **Cleaning:** every file through deep-filter as a whole, which resamples to DeepFilterNet's 48 kHz and back. DeepFilterNet 3: `deep-filter --compensate-delay -o <out> <files>`; DeepFilterNet 3, at most 12 dB less: `deep-filter --compensate-delay --atten-lim-db 12 -o <out> <files>`. Through sherpa-onnx (`lib/benchmark/sherpa-denoise.ts`), each file as a whole at the models' own 16 kHz. DPDFNet-8: `sherpa-denoise --denoiser dpdfnet --model dpdfnet8.onnx -o <out> <files>`; DPDFNet-8, at most 12 dB less: `sherpa-denoise --denoiser dpdfnet --model dpdfnet8.onnx --atten-lim-db 12 -o <out> <files>`; GTCRN: `sherpa-denoise --denoiser gtcrn --model gtcrn_simple.onnx -o <out> <files>`; VoxLock, the voice from the clip: `sherpa-denoise --denoiser voxlock --enroll enroll.onnx --chunk chunk_int8.onnx -o <out> <files>`; VoxLock, the voice from a clean recording: `sherpa-denoise --denoiser voxlock --enroll enroll.onnx --chunk chunk_int8.onnx --voice-samples <clean clips> -o <out> <files>`. VoxLock keeps the voice of a 3 s sample and removes the others: the loudest 3 s of the clip's first 15 s, or with `--voice-samples` of its clean recording. That stands in for a speaker's calibration and is its best case: the same sentence, the same recording.
- **Transcribing:** each file as one sentence through the app's own Transcriber, no prompt, as the benchmark suite does.
- **If it passes:** a setting, off by default, that cleans each finished sentence before the final pass. Never before voice detection: the voice detector, the crosstalk gate and the speaker profiles of #78 keep hearing the raw audio, so no calibration has to be redone. Its delay must be measured in the live path, and the stress tier's delay checks must still pass. VoxLock would take the voice to keep from the mic's speaker profile: its calibration recording.
