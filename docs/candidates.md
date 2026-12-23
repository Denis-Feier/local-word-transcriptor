# Candidates and open ideas

What could come next: fish.audio, which was named as a candidate for implementation, the ideas taken from mlx-audio,
and the open issues. Written on 2026-11-30 as a handover. Nothing in this file is built yet.

## fish.audio

[Fish Audio](https://fish.audio/) is mainly a **text-to-speech** company (voice cloning, expressive voices), with a
cloud speech-to-text API beside it. Looked up on 2026-11-30 from its docs, its Hugging Face pages and its S2
technical report; nothing was run.

### What it offers

**Speech-to-text (cloud only):**

| | Batch | Realtime |
|---|---|---|
| Model | `transcribe-1-pro` (recommended; `transcribe-1` retires 2026-12-31; `transcribe-2-pro` appears in the API schema, undocumented) | `transcribe-stream-1`, **in preview** |
| Endpoint | `POST https://api.fish.audio/v1/asr` (multipart or msgpack, model in a `model` header) | `wss://api.fish.audio/v1/asr/realtime`, server-side only |
| Audio | WAV, MP3, AAC, FLAC, Ogg, WebM, MOV; up to 60 min a request | 16-bit mono PCM (`pcm_s16le`), 8–48 kHz, chunks of 20–40 ms; sessions up to 60 min, turns up to 60 s |
| Output | text, word-level segments, diarization (`num_speakers`, speaker turns), audio-event tags like `[laughter]` | `draft` partials (first ~0.5 s after speech starts), `committed` final per turn (~1.1 s after the speaker stops), end-of-turn and backchannel events |
| Language | optional ISO 639-1 hint, auto-detect always on; **no language list**, Romanian not mentioned | "29 supported codes", list not on the page; **Romanian not confirmed** |
| Price | $0.36 per audio hour, billed per second including silence | $0.36 per session hour |

**Text-to-speech:**

- Models: **S2-Pro** (open weights, ~4B + 400M parameters, 83 languages, **Romanian listed** among "other supported
  languages"), S2.1-Pro, Drama 3 (35B MoE, 3B active), S1 (proprietary, retiring 2026-12-31), S1-mini (0.5B, open
  weights, 13 languages, no Romanian).
- Voice cloning from reference audio, emotion and tone markers like `(whispering)`, free-form instructions in S2.
- Streaming: S2 reports ~100 ms to first audio and RTF 0.195 on one NVIDIA H200; the API's S1 has ~0.38 s P50 to first
  playback.
- Price: $15 per million UTF-8 bytes for S2-Pro / S2.1-Pro (about 12 hours of speech per million bytes, by their note),
  a free S2.1-Pro tier, Drama 3 $50 per million.
- **Licences:** S2-Pro weights are under the *Fish Audio Research License*: research and non-commercial use free,
  **commercial use needs a separate licence** from Fish Audio. S1-mini is CC-BY-NC-SA-4.0. The fish-speech code is
  under the Fish Audio Community License. Hardware needs are not stated beyond "a consumer GPU"; nothing about Apple
  silicon.
- Data retention for API audio is not stated on any page we read.

### How it fits this app

| Possible use | Fit | Notes |
|---|---|---|
| **A second cloud transcription option**, beside ElevenLabs | possible, measure first | Same shape as ElevenLabs Scribe v2 Realtime (WebSocket, partials and finals, PCM, $0.36 vs $0.39 an hour). It could reuse the per-sentence streaming seam in `lib/engines/elevenlabs.ts` (`Engine.stream()`). But Romanian is not confirmed for either model, realtime is in preview, and there is no published Romanian WER. Its turn detection would overlap the app's own voice detector and segmenter; the app should keep deciding sentences and send one sentence per session, as it does with ElevenLabs. |
| **Speaker labels from the batch API** | weak | Diarization after the meeting on the saved WAV, but that sends the whole recording to the cloud; transcribe.cpp's Sortformer can do it locally. |
| **Local transcription** | no | Fish has no open-weights speech-to-text model. Its in-house ASR (a Qwen3-Omni fine-tune used for labelling data) is not released. |
| **Spoken output** (reading captions or translations aloud for a listener, #74) | later, licence first | S2-Pro lists Romanian and could voice translated captions, but commercial use needs a licence from Fish Audio and there is no Mac runtime. The cloud API would send text, not audio, which is a smaller privacy step. |
| **Synthetic test voices** | interesting | The stress tier voices its meetings with macOS `say -v Ioana`, one voice at different rates. S2-Pro (or the API) could make several natural Romanian voices for `test/fixtures/meeting-ro.txt`, cached locally like today. Non-commercial research use of the weights fits test data; check the licence before committing generated audio. |

### Recommended first step

Measure before building, as with every model here: run `transcribe-1-pro` (batch) on the 100 FLEURS Romanian clips of
the one-hour suite and score it with `lib/wer.ts`. FLEURS is public, so no private audio leaves the computer. It costs
about $0.10 (16 minutes of audio). If it lands near Canary (6.0 %) or ElevenLabs (≤ 5 % claimed), try
`transcribe-stream-1` on the same clips through a stand-in of the ElevenLabs engine and measure live-text steadiness.
Ask Fish Audio about data retention before offering it to users. Keep it in the same rules as ElevenLabs: never the
default, only with the user's own key, footer turns amber, left out of `npm run benchmark` unless named.

Sources: [speech-to-text docs](https://docs.fish.audio/features/speech-to-text.md),
[API reference](https://docs.fish.audio/api-reference/endpoint/openapi-v1/speech-to-text.md),
[realtime](https://docs.fish.audio/features/speech-to-text/realtime.md),
[pricing](https://docs.fish.audio/developer-guide/models-pricing/pricing-and-rate-limits.md),
[S2-Pro](https://huggingface.co/fishaudio/s2-pro), [S1-mini](https://huggingface.co/fishaudio/s1-mini),
[fish-speech](https://github.com/fishaudio/fish-speech),
[Fish Audio S2 Technical Report (arXiv 2603.08823)](https://arxiv.org/html/2603.08823v2).

## Ideas from mlx-audio (reviewed 2026-11-11)

[mlx-audio](https://github.com/Neywa-Labs/mlx-audio) is a Python package for Apple silicon. Conclusion: **take the
ideas, not the library**: the app ships Mac and Windows installers without Python, and most of what is worth having
is already in transcribe.cpp 0.4.1, the engine we ship (`createDiarizeSession()`, `createLangIdSession()`,
`task: 'translate'`).

| # | Idea | Runs on | Status |
|---|---|---|---|
| 1 | Speaker labels after the meeting (Sortformer 4spk v2.1, 139 MB, 14.7 % DER on AMI, 111× real time on an M4) | Mac and Windows, transcribe.cpp | not filed: every speaker has their own mic |
| 2 | English captions from Canary (one extra decode per final, ~0.15 s) | Mac and Windows, transcribe.cpp | [#74](https://github.com/Denis-Feier/local-word-transcriptor/issues/74) |
| 3 | Live speaker labels (Nemotron 3 Diarization, 100M, up to 8 speakers, ~1 s latency) | Mac only, Python sidecar | not filed |
| 4 | Romanian or English per sentence (VoxLingua107 language ID, 27 MB, Apache-2.0) | Mac and Windows, transcribe.cpp | [#72](https://github.com/Denis-Feier/local-word-transcriptor/issues/72), [#73](https://github.com/Denis-Feier/local-word-transcriptor/issues/73) |
| 5 | Noise removal before transcribing (DeepFilterNet 3; later DPDFNet, GTCRN and VoxLock through sherpa-onnx) | measured on the Mac: none passes gate G75 (2026-12-17, 2026-12-22) | [#75](https://github.com/Denis-Feier/local-word-transcriptor/issues/75), not built |
| 6 | Nemotron unified on MLX without PyTorch (744 MB at 8-bit instead of 2.5 GB + 1.4 GB Python) | Mac only | only if a Python/MLX sidecar exists for idea 3 |
| 7 | True streaming live text | Mac only | not now: Romanian WER rises from 9.4 % to 13.4–15.2 % at low latency, against Canary's 6.0 % |

Not to take: Smart Turn v3 (end of turn from audio; no Romanian), Canary/Parakeet/Whisper on MLX (would drop Windows),
Parakeet Redux on MLX (Parakeet Ultra is better), its English-only WER scorer, Mega-ASR routing (no Romanian; our
version would mean two models loaded), and its TTS, voice cloning and music.

## Open issues

Product direction from the user (2026-11-11): **Romanian first**, but some speakers will mix in English and some may
not speak Romanian; every speaker has their own mic. Every new setting is off by default, so the app behaves as today
until someone changes it.

| Issue | Goal | Key points |
|---|---|---|
| [#72](https://github.com/Denis-Feier/local-word-transcriptor/issues/72) Language per mic | Romanian (default) or English per mic | transcribe.cpp and whisper.cpp take a language per call, ElevenLabs per connection; Jackrabbit, ro-fast-conformer, Parakeet Ro 110M are Romanian only; Nemotron and Apple dictation fix it at start. Measure Canary on FLEURS English told `ro` vs `en` first. Risk: the copy check counts shared words, so an English copy of Romanian bleed would not be caught |
| [#73](https://github.com/Denis-Feier/local-word-transcriptor/issues/73) Auto Romanian/English per sentence | language ID before each final, Romanian unless English is clearly more likely (start at p(en) > 0.8) | measure accuracy on 1 s and 2 s cuts and the added delay; record ~20 mixed sentences ("am făcut deploy pe staging") to see how much mixing inside a sentence costs; Nemotron 3.5 Transcribe 30B handles code-switching but needs > 24 GB |
| [#74](https://github.com/Denis-Feier/local-word-transcriptor/issues/74) Translated captions | Romanian lines with English captions under them (and the reverse), saved as `<stamp>.en.txt` | Canary only; translations below finals in priority, never dropped; score with chrF or BLEU on FLEURS |
| [#75](https://github.com/Denis-Feier/local-word-transcriptor/issues/75) Noise removal | measure whether a cleaner before transcription lowers WER in noise | gate G75 failed for DeepFilterNet 3 (2026-12-17) and for sherpa-onnx's DPDFNet-8, GTCRN and VoxLock (2026-12-22, `benchmarks/denoise/`); closest: DPDFNet-8 at 12 dB, noise at 10 dB −29 % / −21 % where −33 % was needed. Not built |
| [#52](https://github.com/Denis-Feier/local-word-transcriptor/issues/52) Stress re-run | the full stress tier passing on main | all findings fixed; last open point is the 3-mic memory step of 2026-11-15 (`--only STRESS-MIC3` again) |

## Smaller ideas noted along the way

- sherpa-onnx's CoreML provider for Parakeet Redux (never tried).
- Nemotron unified's buffered streaming mode (chunk 0.56 s): only worth a prototype if offline accuracy comes close to
  Canary, which it does not (10.2 % vs 6.0 %).
- Noisy sentences to Jackrabbit (12 % at 10 dB SNR vs Canary's 20 %): two models loaded and Jackrabbit is
  non-commercial.
- Learn each mic pair's level difference, or a short calibration at Start, to fix `KNOWN-01` and `UNIT-GATE-05`.
- Code-sign the installers with a developer certificate.
- The README's model table could gain each model's measured capacity from `STRESS-CAP-01` (can it keep up with a long
  meeting, and with how much to spare).
