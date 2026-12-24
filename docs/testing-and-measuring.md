# Testing and measuring: lessons

How the project tests itself, and the lessons about measuring that cost the most time to learn. Written on
2026-11-30 as a handover. The rules themselves live in `TESTING.md` (written for agents; §2 are the rules, §3 the
per-merge routine, §12 every run, §14 the stress plan) and `CLAUDE.md`.

## The tiers

| Command | Time | What | When |
|---|---|---|---|
| `npm run test:quick` | ~1 min | static checks (incl. `STATIC-03`: the plan and the tests agree; `STATIC-06`: typecheck; `STATIC-07`: `public/` is a fresh emit of `web/`), unit tests | while working |
| `npm test` | ~8 min | + protocol, smoke, two-mic scenarios, the page in Electron, the robot user (`UI-ROBOT-*`), accessibility, privacy (`SMOKE-04/05`), on Linux the virtual meeting room (`ROOM-*`) | before merging any feature branch; GitHub runs it on every pull request |
| `npm run test:full` | ~20 min | + robot presses nobody has run yet, every installed speech engine, a 10-minute conversation | for audio, voice detection, crosstalk, session, engine or transcriber changes, and on main after every merge (result in §12) |
| `npm run test:stress` | ~4.5–5 h | long meetings: a 4-hour meeting at 8×, 3 mics for 2 h, a 2-hour real-time soak through the page, disconnects, crashes, full disk, capacity of every model | before a release; a FAIL blocks it unless the user accepts it |
| `npm run benchmark:suite` | ~1 h | accuracy, speed, live-text steadiness, noise, silence for every model | when models change; shareable from any computer |
| `npm run benchmark:denoise` | ~45 min | WER before and after noise removal (DeepFilterNet 3; sherpa-onnx's DPDFNet, GTCRN and VoxLock), Canary and Parakeet Ultra (#75) | to decide on a noise-removal setting (gate G75) |
| `npm run benchmark:live-stream` | ~15 min | the live line streamed by Nemotron unified (0.32 / 0.56 / 1.12 s look-ahead) with Canary's finals, against Canary's guesses with Steady live text (#109) | to decide on a streaming live text setting |

Every run writes a signed report to `test-results/<start>_<commit>/`: the exact start, the computer, power source, and
one row per test (✔ / ✖ / ◌ known limit / – skipped).

## Rules that proved their worth

- **Never test on private data.** Tests never read `transcripts/`, `.settings.json` or a real microphone. The UI tests
  use fake mics (`test/ui/preload.cjs`; Chromium's own fake mics are silent in Electron). Reproductions use FLEURS or
  synthetic voices.
- **Every bug gets a test that fails without the fix,** named in the issue and in `TESTING.md` §7, and the stress
  finding row in §14.5 says which check will confirm it at the next stress run.
- **Thresholds only get stricter.** A threshold the first baseline missed because of the test (not the app) is
  corrected once, with the reason in §13. After that it never loosens.
- **Decisions belong to the user.** When a stress finding is about what the app *should* do (D1–D5), it becomes a
  question issue and runs as a known limit until decided.
- **Re-run only what failed** while fixing; run the whole tier again only when a fifth or more failed.

## Lessons about measuring

### Memory on macOS

1. **Resident size lies on macOS** (#52, §14.5 #20). V8 and malloc hand freed pages back as reusable
   (`MADV_FREE_REUSABLE`), and they stay resident until macOS needs them. The server's RSS stayed at ~350 MB after V8
   shrank its heap from 143 to 19 MB, and dropped 80 MB for three minutes when another app needed memory. The stress
   tier now reads the **physical footprint** (what `top` shows as MEM), and two-moment checks take the median of 5
   readings.
2. **A straight line through samples is the wrong leak test** (#48). A rise that comes back down, or noisy samples,
   reads as growth. A leak raises the *floor* memory falls back to; a burst does not. The checks compare the low points
   (10th percentile) of the first and last 30 minutes after warm-up, require memory to come back within 50 MB of the
   start after a peak, and spread any rate over at least 2 hours.
3. **Playing a meeting at 8× changes V8's behaviour** (§14.5 #22). The server allocates eight times as fast, so V8
   doubled its young generation 16 → 32 → 64 → 128 MB in the first 80 minutes, and macOS kept charging those pages after
   V8 shrank it. In real time it never grew (the soak kept a 14 MB heap for 2 hours). The 8× meetings now start the
   server with `--max-semi-space-size=16`.
4. **The page's process memory is mostly the renderer's caches.** The page's JS heap stayed at 3–4 MB while the process
   swung 177–384 MB. The leak check for the page is its JS heap and DOM node count; the process only gets a 500 MB
   ceiling.
5. **Native memory makes bursts while long sentences are transcribed** (§14.5 #25): 230–300 MB above the start during
   the presentation's 19–20 s pieces, gone within ten minutes. Peaks are allowed up to 400 MB if they come back down.
   One open question: the 3-mic meeting of 2026-11-15 stayed ~65 MB up after a Bluetooth-dropout burst; it needs
   `npm run test:stress -- --only STRESS-MIC3` again to see whether that repeats.

### Speed and delay

1. **Heat is a variable.** The stress Mac is a fanless MacBook Air. Started 11 minutes after a full tier, macOS reported
   *Heavy* thermal pressure and the model took 5–10× longer on the same audio (Parakeet 110M 34 ms → 168–429 ms a
   sentence), so the meetings fell behind. The meeting groups now wait for nominal pressure before they start, record it,
   and a speed check that fails only while macOS was heavy is a known limit. Run the long groups one at a time on a
   cool, idle Mac.
2. **Keep the Mac awake.** A full tier failed once because the Mac went to idle sleep mid-run (the client clock jumped
   from 6.7 s to 597 s). Runs now hold `caffeinate` and say which power source they ran on.
3. **Judge "keeps up" on solo lines.** Lines said over other speech wait for the other mic by design (D5), so a p95 over
   all lines sits on the edge of that group and moves with one line. The p95 of solo lines is the honest number.
4. **Compare like with like.** Three clients at once looked 2× slower than one, but the baseline was a different,
   shorter meeting. Each client is now compared with its own meeting played alone first. The queue stays first come,
   first served: the model was busy only ~12 % of the time.

### Running and reading runs

1. **A run that ran nothing must fail.** A command pasted from a chat carried an invisible U+2028 line separator after
   `--only STRESS-SOAK`; it matched no group and the runner reported PASS with 0 tests. `--only` now strips invisible
   characters and a run with no tests fails (§14.5 #26).
2. **A ready line is an API.** When #38 changed the server's ready line to say where the model runs, every suite that
   started a server waited for the old text and failed after 2 minutes. Tests should wait for a structured signal, not a
   log string.
3. **Screenshots are not checks.** Electron's `capturePage` failed now and then (`UnknownVizError`) and stopped the UI
   suite. A failed screenshot no longer ends the suite.
4. **Teardown can hang.** The UI suite hung twice in its `finally` while stopping stand-in servers; their `close()` is
   now bounded.
5. **Worktrees for main runs.** Runs on main were made in a temporary worktree with `node_modules`, `models`,
   `python/.venv` and `benchmarks/data` linked, so the report says "uncommitted changes" even when nothing was.

## Reproducing issues without the user's Mac

Cloud containers cannot download the models or use a GPU, so issue work there used two tricks, kept in the project's
shared files (not in git):

- **In-process harnesses** (`issue-3/tools/harness.mjs`, `issue-47/tools/soak.mjs`): the stress meeting played 100 ms at
  a time straight into a `Session`, voiced with FLEURS clips or `espeak-ng -v ro`, scored against the ground truth.
- **An oracle model** that returns the true text after a fixed 150 ms of audio: it isolates the session's behaviour
  (gate, waiting, ordering) from the recognizer's errors.
- The tests' model is chosen with `TEST_MODEL` (default Parakeet Romanian 110M, the fastest); on Linux runs used
  `TEST_MODEL=parakeet-tdt-0.6b-v3`.

The user then ran the full and stress tiers on the Mac and pasted the results back, which went into `TESTING.md` §12.

## The TypeScript migration (2026-11-06 to 11-08)

The code moved from JavaScript to TypeScript in five phases without a big-bang rewrite, every step leaving main green:
tooling, shared types (`types/`), JSDoc annotations, renames to `.ts`, the page, then strict options
(`exactOptionalPropertyTypes`, #61). Node runs `.ts` directly (type stripping, Node ≥ 22.18), so there is no server
build, imports name `.ts`, and only erasable syntax is allowed (no enums, namespaces, parameter properties). The page's
`web/*.ts` is emitted into the committed `public/*.js`. Details and the decisions: [typescript-migration.md](typescript-migration.md).
