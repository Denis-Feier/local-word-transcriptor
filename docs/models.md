# Speech models and runtimes

Every Romanian-capable speech model the project has run, measured, added, dropped or ruled out, with the reasons,
and what we learned about the runtimes behind them. Written on 2026-11-30 as a handover. The live table for users is
in the README (*Models*); this file keeps the reasoning and the dead ends.

All measured numbers are from the Apple M5 (10 cores, 24 GB) unless said otherwise. WER is on FLEURS Romanian (see
[datasets.md](datasets.md)), "with / without diacritics".

## Where things stand

- **Default: NVIDIA Canary 1B v2** (`handy-computer/canary-1b-v2-gguf`, Q8_0, 1.1 GB, CC-BY-4.0) on transcribe.cpp,
  GPU first. 6.0 / 5.6 % on the 100-clip suite, 6.8 / 6.6 % on all 883 clips (NVIDIA publishes 6.6 %), 55× real time,
  ~175 ms a sentence, nothing invented on silence. It is the default since the first commit and nothing measured since
  has beaten it on Romanian. The installers carry it, so the desktop app works offline from the first start.
- **Recommended second: TranscribePsy2 0.6B** (Tether, 9.2 / 8.8 %, 740 MB, Apache-2.0; December 2026, see below),
  converted in the app from its `.nemo`. It replaced Parakeet Ultra (10.0 / 9.7 %, 72–98×, CC-BY-4.0): side by side it is
  more accurate, better in noise and steadier, at about the same speed. Parakeet Ultra moves to *Other*.
- **Everything else is under *Other models*** with a one-line reason, ranked by the #28 rules: within ~1.5 WER points
  of the best local model, steady live text with the default setting, fast enough for a live guess every ~0.5 s, and
  a licence that allows the use.
- **Added on request: Qwen3-ASR 1.7B and 0.6B** (December 2026), see below. Measured on 2026-12-18: 20.4 % and
  37.3 % WER, slower than Canary and both invent text on silence, so they stay last in *Other*.
- **One cloud option:** ElevenLabs Scribe v2 Realtime, only with the user's own API key, never the default, never in the
  benchmark (it bills and sends the audio away).

## The measured ranking (one-hour suite, 2026-11-02, 2026-11-08, 2026-12-18 and 2026-12-22)

| Model | Runtime | WER (with / without diacritics) | Speed | Live erasure, steady | WER at 10 dB SNR | Invents on silence | Verdict |
|---|---|---|---|---|---|---|---|
| Canary 1B v2 | transcribe.cpp, GPU | 5.98 / 5.57 % | 55× | 0.28 | 20.1 % | 0 / 4 | **Default** |
| TranscribePsy2 0.6B (Tether, #113) | transcribe.cpp, GPU (converted from its `.nemo`) | 9.18 / 8.82 % | 90× | 0.28 | 20.3 % | 0 / 4 | **Recommended** |
| Jackrabbit 110M Romanian (Surogate) | NeMo (Python), MPS | 7.77 / 7.58 % | 25× | 0.09 | 12.2 % | 0 / 4 | Other: steadiest live text and best in noise, but non-commercial and needs Python |
| Whisper large-v3 | whisper.cpp, GPU | 9.05 / 8.54 % | 7× | 0.13 | 24.2 % | 0 / 4 | Other: a live refresh only every ~3 s |
| Parakeet Ultra 0.6B | transcribe.cpp, GPU | 10.00 / 9.68 % | 72× | 0.39 | 27.2 % | 0 / 4 | Other: fast, but TranscribePsy2 is more accurate (recommended until 2026-12-22) |
| Orukeet 0.6B | transcribe.cpp, GPU | 10.19 / 9.87 % | 76× | 0.28 | 31.0 % | 0 / 4 | Other: as good as Parakeet Ultra, CC-BY-SA |
| Nemotron unified 0.6B (#60) | NeMo (Python), MPS | 10.19 / 9.91 % | 48× | 0.35 | 27.6 % | 0 / 4 | Other: steadiest coverage (88 %), but Python and ~11 s to load |
| FastConformer Romanian 114M (UPB NLP) | NeMo (Python), MPS | 11.28 / 10.96 % | 93× | 0.30 | 20.6 % | 0 / 4 | Other: lowercase, no punctuation, **no licence** on Hugging Face |
| Parakeet Redux (#60) | sherpa-onnx, CPU | 11.42 / 10.96 % | 37× | 0.40 | 22.6 % | 0 / 4 | Other: CPU only, 2.7 GB of memory |
| Whisper large-v3 Romanian (BuzzASR) | whisper.cpp, GPU | 11.68 / 11.41 % | 4× | 0.05 | 21.7 % | 1 / 4 | Other: slowest |
| Whisper large-v3 turbo | whisper.cpp, GPU | 11.92 / 9.18 % | 17× | 0.29 | 29.4 % | 1 / 4 | Other: drops diacritics |
| Parakeet TDT 0.6B v3 | transcribe.cpp, GPU | 12.06 / 11.69 % | 86× | 0.41 | 33.3 % | 0 / 4 | Other: Parakeet Ultra is its better retrain |
| Parakeet Romanian 110M (Politehnica) | transcribe.cpp, GPU | 12.56 / 11.92 % | 216× | 0.31 | 17.9 % | 0 / 4 | Other: fastest, lowercase, no punctuation |
| Apple on-device dictation (macOS 26) | Swift helper, Speech framework | 16.72 / 16.40 % | 62× | 0.04 | 52.9 % | 1 / 4 | Other: collapses in noise, no punctuation |
| Whisper small Romanian (readerbench) | whisper.cpp, GPU | 19.37 / 19.05 % | 26× | 0.31 | 49.6 % | 4 / 4 | Other: invents text on silence, fails on long sentences |
| Qwen3-ASR 1.7B (Alibaba) | transcribe.cpp, GPU | 20.37 / 18.14 % | 9× | 0.22 | 51.1 % | 4 / 4 | Other: 3× Canary's WER, ~6× slower (a final ~1.3 s after a pause), invents text on silence (a 20-word sentence on 10 s) |
| Qwen3-ASR 0.6B (Alibaba) | transcribe.cpp, GPU | 37.32 / 34.86 % | 20× | 0.44 | 63.6 % | 3 / 4 | Other: least accurate; invents text on silence |

Full reports: `benchmarks/runs/2026-11-02_20-09_mac-m5/report.md`, `benchmarks/runs/2026-11-08_17-28_mac-m5/report.md` and
`benchmarks/runs/2026-12-18_15-50_mac-m5/report.md` (Qwen3-ASR, with Canary and Parakeet Ultra again beside them: the same
WER as on 11-02).

The 2026-12-23 run (`benchmarks/runs/2026-12-23_16-55_mac-m5/report.md`) placed TranscribePsy2, with Canary and Parakeet
Ultra again beside it (the same WER as on 11-02; Parakeet Ultra faster than then, 97×, and Canary the same). A first run the
evening before (`benchmarks/runs/2026-12-22_19-44_darwin`) gave the same WER, but a game was using the GPU, so its speeds
and live-text timings are not used.

The 2026-12-25 run (`benchmarks/runs/2026-12-25_17-30_mac-m5/report.md`) measured the 11 models then installed on the same 100
clips. Each one's WER without diacritics is within 0.2 points of its earlier run. Whisper turbo was slower than on 11-02
(13× against 17×; the cause is not known). The table above keeps the earlier figures.

## Added in December 2026: Qwen3-ASR

Alibaba's [Qwen3-ASR](https://huggingface.co/collections/Qwen/qwen3-asr) 1.7B and 0.6B (Apache-2.0): an audio encoder
feeding a Qwen3 language model that writes the transcript, 30 languages, Romanian among them. Earlier ruled out
without running it ("20–44 % on Romanian"); added in December 2026 because the user asked for both sizes, to be
measured here before anyone picks them.

- **Runtime:** transcribe.cpp, already in the app (0.4.1 has the `qwen3_asr` family), with handy-computer's Q8_0
  GGUFs (`handy-computer/Qwen3-ASR-1.7B-gguf`, 2.19 GB; `-0.6B-gguf`, 850 MB). So: GPU first, CPU fallback, in the
  desktop app too, and nothing new to ship. The official `qwen-asr` Python package (transformers or vLLM) was not
  needed.
- **Published numbers** (transcribe.cpp's own runs of the Q8_0 files, FLEURS test): Romanian 20.46 % WER for the
  1.7B and 40.65 % for the 0.6B (English 3.2 / 4.2 %, Italian 2.7 / 5.2 %). Speed on an M4 Max with Metal: 1.7B 45×,
  0.6B 75× real time on an 11 s clip.
- **First look on the M5** (2026-12-18, `ENG-09`, not the benchmark): both load on Metal in under 0.3 s; per sentence
  through the app, median 732 ms for the 1.7B and 288 ms for the 0.6B (Canary 259 ms). On the synthetic fixture the
  1.7B made 13 % WER, the 0.6B 45 %, and the 0.6B wrote the same voice differently from run to run, enough to fail
  the scenarios' text check (`SCN-01`, `SCN-04`) while keeping every sentence on the right mic.
- **How the app runs them:** told the audio is Romanian (transcribe.cpp renders `language Romanian<asr_text>` as the
  start of the answer) instead of auto-detecting among 30 languages. No previous-text prompt (`noPrompt`): it would
  go into the system message, transcribe.cpp notes that the 0.6B echoes that text into its output, and the
  benchmark measures every model without one.
- **The benchmark** (2026-12-18 on the M5, `benchmarks/runs/2026-12-18_15-50_mac-m5`, 16.5 min, on AC): the 1.7B
  20.37 % WER (18.14 % without diacritics), 9× real time, 1,062 ms per sentence (Canary 176 ms); the 0.6B 37.32 %
  (34.86 %), 20×, 489 ms. Both agree with transcribe.cpp's published numbers. In noise at 10 dB 51 % and 64 %. On
  silence the 1.7B invented text 4 times of 4 ("într-o zi." on 3 s, a 20-word sentence on 10 s), the 0.6B 3 of 4. The
  1.7B's live text rewrites least (0.22 steady) only because it guesses ~6 times a sentence where Canary guesses 19. No
  output looped, came back empty or held English or a `language` tag; once a live guess of the 0.6B held Chinese
  characters ("haideți罗马șe"), never a final line.
- **Placed** by the #28 rules: in *Other*, after Whisper small Romanian, the 1.7B before the 0.6B. Neither is close to
  the recommended models' accuracy, and both invent text on silence, which `STRESS-CAP-03` (4 minutes of nobody
  speaking) now checks for every model in each stress run.

## Models tried and not added

| Model | What we did | Result | Why not |
|---|---|---|---|
| **Meta Omnilingual ASR** CTC 1B, CTC 3B, LLM 1B (2026-11-01) | ran on FLEURS with fairseq2 on MPS, bf16, outside the app | CTC 1B 12.2 / 12.1 % (188 ms a sentence); CTC 3B 9.4 / 9.3 % (552 ms, 12.5 GB of GPU memory, 506 s to load); LLM 1B 8.2 / 8.0 % on the first 200 clips (Canary 6.3 % on the same 200) at **7.1 s a sentence** | none beats Canary; the CTC models spell by sound ("deschii", "1mi0" for "o mie"), write lowercase without punctuation and need a new Python engine; the LLM model is far too slow for live; the 7B does not fit 24 GB. Per-clip results kept in `benchmarks/results/fleurs-ro/omniasr-*.json` |
| **Alibaba Fun-ASR-MLT-Nano-2512** (#60, 2026-11-08) | added on transcribe.cpp (GGUF Q8_0, 891 MB), benchmarked | **67 / 65 % WER**: Romanian-sounding gibberish ("Bunazīvā, monumesskai…" for "Bună ziua! Mă numesc…") with or without the `ro` hint; 3 of 6 stages failed and its decoder began repeating itself | useless on Romanian; licence also unclear (Apache-2.0 on the base card, FunASR Model License v1.1 on the GGUF) |
| **Parakeet TDT 0.6B v3 on sherpa-onnx, int8, CPU** (the original entry) | was the menu entry until #38 | 18.9 / 18.2 % on 175 clips, 307 ms a sentence | replaced by the transcribe.cpp GGUF on the GPU (12.1 %, 111 ms). The int8 export costs a lot of accuracy |
| **Parakeet Redux int8 export** | read its card | 13.86 % vs 7.62 % English for fp32 | the app uses the fp32 export (2.5 GB on disk because the 1.58-bit weights are stored unpacked) |
| ro-fast-conformer CTC head | measured beside its RNNT head | 13.7 % vs 11.6 % | the RNNT decoder is used |

## Models ruled out without running them

| Model | Why |
|---|---|
| **Microsoft VibeVoice-ASR** (evaluated 2026-11-07) | 9B parameters, and its live (realtime) version has no Romanian |
| NVIDIA Nemotron 3.5 Transcribe 30B-A4B | 6.0 % on FLEURS Romanian, a tie with Canary, but 34B parameters and offline only. mlx-audio does run it on Apple silicon (so "data-center GPUs only" is not quite right), but its 4-bit export is 19.3 GB, too big for the 24 GB M5. NVIDIA lists Romanian code-switching as production-ready for it, so it is the model to try on a Mac with 32 GB or more if mixing English inside sentences turns out to matter (#73) |
| NVIDIA Nemotron 3.5 streaming 0.6B | 26–32 % on Romanian |
| Qwen3.5-Omni | 20–44 % on Romanian, like Qwen3-ASR (which was added later, see above) |
| Meta Seamless M4T v2 / MMS | 8.9 % but PyTorch only (~9 GB), non-commercial licence, less accurate than Canary |
| Voxtral (and Voxtral Realtime), Phi-4-multimodal, Granite Speech, Canary-Qwen, Kyutai, Moonshine, Cohere Transcribe | no Romanian |
| TransferRapid whisper-large-v3-turbo_ro | 4.7 % on its own Common Voice test, no FLEURS number, non-commercial licence |
| Phonon-2.5 | a compressed Parakeet TDT v3 with no Romanian figures; at most a benchmark entry |
| Open ASR Leaderboard category winners (Nov 2025 post) | none useful: the winners are English-only or already in the app |

## The runtimes

| Runtime | Models | How it runs | Lessons |
|---|---|---|---|
| **transcribe.cpp** (`transcribe-cpp` npm, 0.4.1) | Canary, TranscribePsy2, Parakeet Ultra / v3 / Romanian 110M, Orukeet, Qwen3-ASR 1.7B / 0.6B | in the Node process, GGUF Q8_0; picks the GPU itself (Metal on a Mac, Vulkan on Windows, so NVIDIA cards back to the GTX 600 series) | The best runtime we have: one engine, Mac and Windows, no Python, GPU by default. It also has language ID (VoxLingua107), diarization (Sortformer) and Canary translation, which the open issues #72–#74 build on. It throws `OutputRepetition` / `OutputTruncated` when a decode runs away; those are **not** GPU faults (see GPU below) |
| **whisper.cpp** (`whisper-server`) | the four Whisper models | a separate process, GPU by default, `--no-gpu` as the fallback | Fine-tunes on Hugging Face have no whisper.cpp files, so the app converts them itself (`lib/convert-whisper.ts`, a JavaScript port of the converter, no Python) and quantizes to q8_0. The readerbench model needed the previous-text context turned off, which then made it invent words on silence. Known silence hallucinations ("Mulțumim pentru vizionare!") are filtered in `lib/text.ts` |
| **NeMo in Python** (`python/nemo_server.py`, its own `python/.venv`, ~1.4 GB) | Jackrabbit, ro-fast-conformer, Nemotron unified | a small local HTTP server; `--device auto` (MPS on a Mac, `PYTORCH_ENABLE_MPS_FALLBACK=1`), `--lang` for Nemotron | MPS works for all three and the text is the same as on the CPU. Jackrabbit's 4-gram language-model search stays on the CPU. Pure RNNT models must not get `change_decoding_strategy(decoder_type=…)` (hybrid RNNT/CTC only), or they fail to load. Python models cannot ship in the installers, so the desktop app does not offer them. Loading takes 7–12 s |
| **sherpa-onnx** (`sherpa-onnx-node`) | the Silero voice detector; Parakeet Redux | CPU; the detector in process, Parakeet Redux in a Node process of its own (`lib/engines/child.ts`, #102) | The only engine without a GPU path. In the server's process Parakeet Redux did not give its memory back when unloaded: the recognizer's 2.6 GB waited for a garbage collection (the binding has no `free()`), then ~700 MB of freed blocks stayed with macOS's allocator and ~90 MB of ONNX Runtime's allocations for good; its own process ends on unload and takes all of it along. Its `Vad` has no `free()`, only `reset()`, and each detector holds ~3 MB of native memory V8 cannot see, so detectors are pooled and reused (#4). Its macOS build has the CoreML provider, never tried |
| **Apple Speech** (`native/apple-speech/`, Swift) | Apple on-device dictation (`DictationTranscriber`, macOS 26) | compiled on demand with the Xcode command-line tools (~11 s); macOS keeps the model and picks the chip | Apple's newer `SpeechTranscriber` has no Romanian. Source setup only, not in the desktop app |
| **ElevenLabs SDK** | Scribe v2 Realtime | one realtime WebSocket per sentence, opened when speech starts; the final asked for at the pause (~150 ms plus the network) | Importing the SDK at startup cost ~150 MB and up to 0.8 s for every user; now only its live connection is imported (23 MB), and only when the cloud model is chosen. $0.39 per audio hour (Nov 2026), only speech is sent (the app's own voice detector gates it) |

## GPU first, CPU as the fallback (#24, #25, #38, #39, #66)

Decided on 2026-11-02: every model that can use the GPU does, and the CPU is only a fallback.

- If a model cannot load or run on the GPU, it is loaded again on the CPU and keeps working, slower. The page's status
  says where it runs ("Canary 1B v2 · ready on GPU", hover for the device and why not the GPU).
- A model that fails on the GPU mid-meeting moves to the CPU: the NeMo server on any GPU error, a transcribe.cpp model
  when the CPU can transcribe the sentence the GPU could not.
- Two things stay on the CPU on purpose: the Silero detector (a 2 MB model every 32 ms, where handing work to the GPU
  costs more than it saves) and Apple dictation, where macOS decides.
- **Lesson from the stress run of 2026-11-09 (#66):** one sentence whose decode began repeating
  (`OutputRepetition`) was taken for a GPU fault, the CPU decoded it slightly differently without repeating, and Canary
  moved to the CPU for the rest of a 2-hour soak: memory 195 → 1,667 MB and solo lines 2.2–3.0 s late instead of
  1.2–1.8 s. Now a stopped-early sentence returns its text so far on the device it ran on, and only other errors try the
  CPU (`UNIT-GPU-08`).
- Docker on a Mac cannot reach the Apple GPU, so everything runs on the CPU there: Canary 0.2–0.6 s a sentence (fine),
  Whisper large ~6.5 s (not live; marked "slow in Docker"). Transcripts are identical either way.

## Added in December 2026: TranscribePsy2 0.6B

Tether's [TranscribePsy2 0.6B](https://huggingface.co/qvac/TranscribePsy2-0.6B) ([#113](https://github.com/Denis-Feier/local-word-transcriptor/issues/113)):
a fine-tune of Parakeet TDT 0.6B v3 for the same 25 languages, released in December 2026 with an optional "clean
mode" that drops fillers. Apache-2.0 from Tether Data; its base model is NVIDIA's, CC-BY-4.0. The card has no
research-only clause (some press said "for research and educational purposes"; the licence itself does not).

- **First measured outside the app** (2026-12-22, NeMo on MPS, the 225 clips of the #75 run, diacritics ignored):
  8.73 % clean against Canary's 5.57 % and Parakeet Ultra's 9.68 %; better than Parakeet Ultra in every condition,
  and better than Canary with another person 10 dB under the speaker (9.68 % against 12.37 %) and at 10 dB SNR
  (19.35 % against 20.07 %). Numbers written as words cost it most: 3 of the 13 clean clips that hold digits came out
  in words in the app's engine ("patru sute trei" for 403), the other 10 kept digits.
- **The GGUF that would not load.** Tether publishes GGUFs (`qvac/TranscribePsy2-0.6B-ggufs`), but for their own
  engine, qvac-fabric-speech.cpp: `general.architecture = parakeet-ctc`, their tensor names and layout. transcribe.cpp
  knows only `parakeet` and refuses the file as an unsupported architecture, in 0.4.1 and in 0.6.0 alike (checked in
  its source). A GGUF is a container, not a format: two engines can disagree on everything inside it.
- **Converted in the app instead.** The `.nemo` (2.6 GB, an uncompressed tar of the config, the SentencePiece
  tokenizer and a PyTorch zip) holds the weights transcribe.cpp's own `scripts/convert-parakeet.py` reads. Its
  `transcribepsy2:` config section and its `clean_mode.*` weights are why NeMo's plain `restore_from` fails; the
  converter only needs the verbatim model and leaves the clean mode out. `lib/convert-parakeet.ts` ports that
  converter and `transcribe-quantize --quant Q8_0` to TypeScript, as `lib/convert-whisper.ts` did for whisper.cpp,
  so no Python is needed and the desktop app can offer the model: it downloads the `.nemo` at a fixed revision,
  checks its SHA-256, converts it (~12 s on a cloud container's CPU, 5.6 s on the M5) and keeps only the 740 MB GGUF. On the real checkpoint
  the file is the same, byte for byte, as the Python converter and the quantizer make, and transcribe.cpp 0.4.1
  scores it 8.73 % on the 100 clean clips, as NeMo did. The port reads only that layout (FastConformer without
  biases, BatchNorm, full attention, an LSTM predictor, a TDT joint) and refuses any other.
- **The benchmark** (2026-12-23 on the idle M5, `benchmarks/runs/2026-12-23_16-55_mac-m5`): 9.18 % WER (8.82 % without
  diacritics, 7.90 % without the sentences that hold digits), against Canary's 5.98 % and Parakeet Ultra's 10.00 %, both
  re-scored as on 11-02. 90× real time, 107 ms a sentence (Parakeet Ultra 97×, 99 ms; Canary 54×, 179 ms), a final line
  133 ms after a pause; loads in 0.2 s. In noise at 10 dB SNR 20.3 % (Canary 20.1 %, Parakeet Ultra 27.2 %); quiet
  speaker 7.3 %, mic across the room 8.1 %; nothing invented on any of the 4 silences. Live text: 0.28 steady erasure,
  Canary's level (Parakeet Ultra 0.39), with 73 % of each sentence shown steady (Canary 73 %, Parakeet Ultra 79 %). A
  run the evening before, with a game using the GPU, gave the same WER. Through the app's engine on the same 100 clips,
  the text of 88 is word for word NeMo's on MPS (the other 12 differ by a word or two: ours is closer to the reference
  on 2, NeMo's on 3). `ENG-10`: the scenarios pass (11 / 0 / 1, `KNOWN-01` as on every engine).
- **Placed** by the #28 rules: the recommended second, in place of Parakeet Ultra, which it beats on accuracy, noise and
  live-text erasure at about the same speed (Parakeet Ultra shows a little more of each sentence steady); Parakeet Ultra
  moves to *Other*, after Whisper large-v3 by its WER. The user chose the swap on 2026-12-22. A licence that allows the use (Apache-2.0,
  its base CC-BY-4.0), steady live text, nothing invented on silence, fast enough. Canary stays the default.

## How a model gets added (the routine that worked)

1. Read the card: licence first (ro-fast-conformer has none; Fun-ASR's two cards disagree), Romanian numbers and on
   which test set, runtime, size.
2. Prefer a runtime the app already has, in this order: transcribe.cpp GGUF, whisper.cpp, sherpa-onnx, NeMo/Python.
   Python models never reach the desktop app. Check that a published GGUF is one transcribe.cpp reads
   (`general.architecture`): TranscribePsy2's was not. A Parakeet TDT `.nemo` in the v3 layout can be converted in the
   app instead (`parakeet` in `lib/models.ts`, `lib/convert-parakeet.ts`).
3. Add it to `lib/models.ts` as *Other*, never the default, and `npm run setup -- <id>`.
4. Run `npm run benchmark:suite -- --models canary-1b-v2,parakeet-ultra,<id>` and compare with the earlier runs
   (Canary and Parakeet Ultra re-scored identically on 11-02 and 11-08, so runs are comparable).
5. Place it by the #28 rules or drop it, update the README table and its *Not included* list, and follow
   `TESTING.md` (`npm run test:full` for an engine change).
