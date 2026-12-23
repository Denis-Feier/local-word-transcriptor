# Streaming live text (#109): 2026-12-22_21-27_live-stream_mac-m5

Measured on 2026-12-22 with Live Transcriber 1.0.1 (312929f, uncommitted changes), transcribe-cpp 0.6.0.

**Computer:** macOS 27.2.1 (build 26B131, Darwin 27.2.0, arm64), Apple M5 × 10, 24 GB RAM, GPU Apple M5 (10 cores), on AC (100 %); Node v24.21.0.

**Sentences:** the suite's live-text stage, 40 FLEURS Romanian sentences (6.6 min), each replayed on a simulated clock as the page sends it (100 ms at a time). The final line is always NVIDIA Canary 1B v2's; only the grey live line changes.

**Streaming model:** nemotron-labs-unified-asr-0.6b-Q8_0.gguf on GPU (Metal), buffered streaming (5.6 s of context, a chunk, a look-ahead), told it hears Romanian.

## The live line

*First words*: median time from the start of the sentence to the first word on screen. *Erasure*: words shown and then taken back, the final replacing the live line included, per word of the final (0 = never). *Coverage*: words of the final already on screen when it arrived. *Replaced by the final*: words on screen that the final did not keep, per word of the final, and in how many sentences. *Raw*: the text as the model wrote it; *steady*: with Steady live text (the default), which also keeps a word back until it is whole.

| Live line | First words raw | First words steady | First words steady, audio alone | Erasure raw | Erasure steady | Coverage raw | Coverage steady | Replaced by the final (steady) | Updates / sentence |
|---|---|---|---|---|---|---|---|---|---|
| NVIDIA Canary 1B v2 guesses (today) | 0.9 s | 2.2 s | — | 1.80 | 0.21 | 99 % | 76 % | 3.0 % of words, 20/40 sentences | 17.6 |
| Streaming, 0.32 s look-ahead | 1.6 s | 1.8 s | 1.8 s | 1.81 | 0.72 | 87 % | 83 % | 11.4 % of words, 39/40 sentences | 47.2 |
| Streaming, 0.56 s look-ahead | 1.8 s | 2.0 s | 2.0 s | 1.46 | 0.60 | 88 % | 81 % | 9.4 % of words, 34/40 sentences | 40.6 |
| Streaming, 1.12 s look-ahead | 2.4 s | 2.9 s | 2.8 s | 0.86 | 0.59 | 87 % | 82 % | 8.5 % of words, 34/40 sentences | 14.3 |

*Audio alone*: when the audio that brought the first words was there, as if the streaming model took no time: the least its first words can take on any computer.

## Word by word

*Delay per word*: how long after a word was said (its end, from nemotron-labs-unified-asr-0.6b-Q8_0.gguf's word times of the whole sentence) it was first on screen, over every word of every sentence; a word first shown by the final counts from the final's arrival.

| Live line | Delay per word raw, median | Delay per word steady, median | steady, 90 % of words within | steady, audio alone | Words timed |
|---|---|---|---|---|---|
| NVIDIA Canary 1B v2 guesses (today) | 0.2 s | 0.9 s | 5.1 s | — | 824 |
| Streaming, 0.32 s look-ahead | 0.4 s | 0.6 s | 1.4 s | 0.5 s | 824 |
| Streaming, 0.56 s look-ahead | 0.5 s | 0.7 s | 1.5 s | 0.7 s | 824 |
| Streaming, 1.12 s look-ahead | 0.9 s | 1.5 s | 1.7 s | 1.4 s | 824 |

## The final line and the cost

*Final after the pause*: median time from the end of the sentence to the final line (a live guess still running delays it; with a streaming live line the final model makes no guesses, but it shares the GPU with the stream's last step). *Live text WER*: the streaming model's own text of each sentence, once its look-ahead is flushed (diacritics ignored), against the final's. *Model time*: both models' time per second of audio. *CPU*: this process's CPU time per second of audio, both models together.

| Live line | Final after the pause | Final WER | Live text WER | Model time per s of audio | Longest stream step | CPU per s of audio |
|---|---|---|---|---|---|---|
| NVIDIA Canary 1B v2 guesses (today) | 439 ms | 5.12 % | — | 409 ms | — | 93 ms |
| Streaming, 0.32 s look-ahead | 322 ms | 5.12 % | 14.05 % | 789 ms | 260 ms | 428 ms |
| Streaming, 0.56 s look-ahead | 319 ms | 5.12 % | 13.40 % | 415 ms | 185 ms | 250 ms |
| Streaming, 1.12 s look-ahead | 317 ms | 5.12 % | 12.42 % | 160 ms | 234 ms | 176 ms |

## Memory

| | Process RSS | Footprint (macOS) | GPU memory free |
|---|---|---|---|
| Before any model | 193 MB | 52 MB | 18186 MB |
| NVIDIA Canary 1B v2 loaded | 208 MB | 176 MB | 17094 MB |
| Both models loaded | 289 MB | 262 MB | 16388 MB |
| After the runs | 244 MB | 308 MB | 16357 MB |

## How it was measured

- Today's live line: the suite's live-text stage as it is (`liveSentence`): a guess of the whole sentence so far at 0.6 s, then every 0.5 s or twice the model's own time, while the model is free; Steady live text on top.
- Streaming: `liveSentenceStreamed`: each 100 ms of the sentence is fed once it exists and the streaming model is free; a new text is on screen when its feed returns. No guesses from the final model.
- A sentence's clock starts with its audio (FLEURS clips start with a little silence, as the app's sentences start with a pre-roll), so first-word times include it for every row alike.
- `run.json` next to this report has every sentence: the guesses or stream updates with their times, the final, the stream's own text.
