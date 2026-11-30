# Project timeline

How the project got where it is, from the git history, the issues and the pull requests. Written on 2026-11-30 as a
handover. Every run on main is in `TESTING.md` §12; every plan change in §13.

| Date (2026) | What happened |
|---|---|
| Oct 29 | First commit: a Node server, a browser page and live Romanian transcription on the Mac. Canary 1B v2 on transcribe.cpp is the default from day one, with Whisper (whisper.cpp, including converted Romanian fine-tunes), Parakeet and Orukeet in the menu. Models ranked on three synthetic clips |
| Oct 30 | Jackrabbit (Python/NeMo engine), the 883-clip FLEURS Romanian benchmark and the Docker setup. Projector captions, the caption window, live speech-detection settings. The Electron desktop app with Mac and Windows installers. Two microphones at once |
| Oct 31 | The AI-maintained test plan (`TESTING.md`) and its tests. A speaker in the room. The first full run with real recordings finds the Bluetooth leak (`SCN-04`). The user manual (EN/RO PDFs) and the skill that keeps it current |
| Nov 1 | The stress tier for long meetings and its first run: issues #1–#13 (disk full, shared files, no backpressure, reconnects, crashes, detector memory, crosstalk, page speed, ordering, clock drift). Fixes for the clock, full disk, same-second files, detector reuse, the silent second Bluetooth headset. Apple on-device dictation, the UPB FastConformer and ElevenLabs Scribe v2 Realtime added as options. Release 1.0.1. Per-mic mute. Research: Omnilingual measured on FLEURS (not added), no model found that beats Canary |
| Nov 2 | Fifteen PRs (#29–#43): the transcript whole on a full disk, a fast page at 5,000 lines, speaking order, the Bluetooth crosstalk fix (#3), decisions D1–D5 built (behind message, reconnect continues the transcript, newest 5 minutes kept, crashing model retried, wait for overlap kept), GPU first with CPU fallback for every model, where-it-runs on the page, Steady live text, the shareable one-hour benchmark, Recommended/Other ranking in the menu |
| Nov 4–5 | The stress tier brought up to date, signed test reports, keep-awake. The first complete stress run on main (4.5 h) finds #44–#50; all fixed or answered the same day (noise levels across reconnect, one line order, resend on crash, publish at once when no copy is possible, three-mic tail leak) |
| Nov 6 | Memory checks judged by low points and each client against itself (#48, #49). The TypeScript migration plan, tooling and shared types |
| Nov 7 | The migration's phases 2–5: every file annotated, renamed to `.ts`, the page moved to `web/*.ts` emitting `public/`, types tightened. Research: VibeVoice-ASR and the November Hugging Face scan; #60 opened for three new models |
| Nov 8 | SIGTERM during model load fixed (#62), `exactOptionalPropertyTypes` (#61). Nemotron unified 0.6B and Parakeet Redux added, Fun-ASR-MLT-Nano measured at 67 % and dropped (#60). The stress re-run on main (#52) |
| Nov 9 | Memory measured as macOS charges it (physical footprint). A repeating decode no longer moves the model to the CPU. Plug-and-play installers: model, voice detector and Visual C++ runtime inside |
| Nov 10–11 | V8's young generation capped for 8× meetings, keeping-up judged on solo lines, heat (thermal pressure) handled in the stress tier. Research: mlx-audio reviewed; #72–#75 opened (language per mic, auto language, translated captions, noise removal) |
| Nov 15 | Stress groups run one at a time on a cool Mac: all keep up. Memory peaks judged by whether they come back down; runs that ran no test fail |
| Nov 30 | This `docs/` handover |

## Who did what

The project is Denis's. Most code, tests, research and these notes were written by Claude in project threads, one
thread per issue or question, with the full and stress tiers run by Denis on his Apple M5 MacBook Air (24 GB) and the
results pasted back into `TESTING.md`. Branches named `claude/project-thread-*` in the run history are those
threads' work.
