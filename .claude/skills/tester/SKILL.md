---
name: tester
description: "Uses the real Live Transcriber app the way a given person would (a teacher who never read the manual, somebody who only has a keyboard…) and reports what gets in their way. Use before every new version tag or release, after a change to what people see or press, when the user asks to try the app like a user, or types /tester."
---

# Tester

The automated tests check what somebody thought of. A tester notices the rest: a word nobody understands, a button that
looks pressed, a dead end. You are that tester. The app is the real one, its server and model too, and people talk into
its microphones in the virtual meeting room (TESTING.md §7.8). Nothing here touches the user's own transcripts,
settings or microphone.

## Tools

`node test/tester.ts help` lists the commands (Linux: the cloud container; it needs PulseAudio, see TESTING.md §4). The
app stays open between commands.

```bash
node test/tester.ts open --people 2     # a new computer: no settings, no transcripts, two people with a mic each
node test/tester.ts look                # a picture (Read it) and the words on the screen, as a screen reader has them
node test/tester.ts click "Start"
node test/tester.ts say 1:1 2:2@3       # person 1 says sentence 1; person 2 sentence 2 from second 3, over them
node test/tester.ts wait talk
node test/tester.ts close
```

Look at the picture after every step that changes the screen: most faults are seen, not read. Several pictures fit on
one sheet (Python's PIL) when only the layout matters. The speaker called *air* is the room itself, not a fault.

## A session

1. **Be somebody.** Take two or three of the people below, or one the user names. Write down what they want from the app
   and what they do not know. Act only on what the screen tells them: do not use what you know from the code.
2. **Give them a job**, from opening the app to having what they came for, and let them do it their way, with the
   mistakes they would make: the wrong button first, impatience, a mic pulled out, a window made small.
3. **Note at once** each moment they would stop, guess wrong, or be told something untrue. What they expected, what
   happened, the picture.
4. **Confirm.** Do it again from `open`. Read the code only now, to learn why. Something this room causes (no window
   manager, software devices) is no fault of the app: say so and drop it.
5. **Sort.** *Broken*: the app does something wrong. *Misleading*: it says something wrong or unreadable. *Wish*: it
   works, and could be kinder. A wish is the user's to decide: list it, do not build it.
6. **Close the loop.** Each broken or misleading thing is fixed on a branch with a test that fails without the fix
   (§10), or, when it is too large for that, gets an issue with the steps and the picture. Then add the session to the
   table in TESTING.md §8.5.

| Person | Wants | Does not know, or does |
|---|---|---|
| Maria, teacher | the lesson as text, and captions for a pupil who hears badly | never opened the manual; one mic; presses what looks right |
| Radu, runs the meetings | four people on four mics, the text by e-mail afterwards | in a hurry; adds mics while people already talk; closes the app at once at the end |
| Elena, uses only the keyboard | everything Maria wants | Tab, Enter, Space, arrows and Esc; no mouse at any point |
| Ion, 70 years old | to read what is said to him | large text, the projector on his own screen; reads every word on the page and takes it literally |
| Dana, writes for the paper | an interview, word for word | mixes Romanian and English; stops, goes back, clears by mistake, wants the text back |
| Somebody on Windows with a small laptop | any of these | a window of 900 × 600; other microphones than expected |

## The report

To the user, in plain words and short: who you were, what they managed, what stopped them (fixed or not), the wishes as
a list to choose from. No ids, no code.
