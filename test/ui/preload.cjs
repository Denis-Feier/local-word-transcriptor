// Loaded into the page by test/ui/run.ts: fake microphones that play the test speakers instead of a real mic, and
// fake audio outputs. A device with audio 'cue' is a mic the test makes speak: window.__say(seconds) plays a tone on it
// (the calibration's reading screens, #83, which find each sentence by the mic's level). The test changes window.__fake to plug devices in and out, re-pair one under a new id, or make
// a mic record at 8 kHz or send only digital silence. Clipboard writes and downloads are captured instead of performed. Nothing is played out
// loud: an output the page picks is silent, and window.__speakerLevel() measures what it would have played.
//
// A page that is no secure context (about:blank, where a test leaves a window so that it says goodbye) has no
// microphones, outputs or clipboard to replace: navigator.mediaDevices and navigator.clipboard are undefined there, the
// lines below threw, and Chromium put "Unable to load preload script" in the page console, which fails UI-LOAD-02
// (TESTING.md §12: 2026-11-05 and 2026-12-17). Such a page is left as it is.
if (!window.isSecureContext) return;

const fs = require('node:fs');
const path = require('node:path');

// A test speaker's WAV as an AudioBuffer, which every opening of a mic that plays it shares: the audio is in the page's
// process once, not as samples plus a copy per opening. In the cloud container that halves what the soak's two
// 20-minute mics hold there (the process 474 → 326 MB after the first minute); on the Mac it changed little (473 → 469
// MB), so STRESS-SOAK-04 judges the page process on its rise instead (TESTING.md §14.5 #28).
const read = (file) => {
  const dir = process.argv.find((a) => a.startsWith('--ui-speakers=')).slice('--ui-speakers='.length);
  const buf = fs.readFileSync(path.join(dir, file));
  const pcm = new Int16Array(buf.buffer.slice(buf.byteOffset + 44, buf.byteOffset + buf.byteLength));
  const buffer = new AudioBuffer({ length: Math.max(1, pcm.length), sampleRate: 16000 });
  for (let at = 0; at < pcm.length; at += 16000) buffer.copyToChannel(Float32Array.from(pcm.subarray(at, at + 16000), (x) => x / 32768), 0, at);
  return buffer;
};
const AUDIO = { a: read('a.wav'), b: read('b.wav'), c: read('c.wav') };
// A fourth voice, for a test of four mics: it adds a device with audio 'd' to window.__fake and writes d.wav.
try { AUDIO.d = read('d.wav'); } catch { /* most tests have three voices */ }
/** The same words again and again, 1.5 s apart (window.__fake.again): somebody who goes on talking, however late the page listens. */
const overAndOver = (once) => {
  const buffer = new AudioBuffer({ length: once.length + 24000, sampleRate: 16000 });
  buffer.copyToChannel(once.getChannelData(0), 0);
  return buffer;
};
const LOOP = process.argv.includes('--ui-loop'); // the stress tier's soak: each mic plays its meeting over and over
const saved = (() => { try { return JSON.parse(sessionStorage.getItem('__fake')); } catch { return null; } })();
window.__fake = saved ?? {
  devices: [
    { deviceId: 'mic-a', label: 'Built-in Microphone', groupId: 'g-a', audio: 'a' },
    { deviceId: 'mic-b', label: 'AirPods', groupId: 'g-b', audio: 'b' },
    { deviceId: 'mic-c', label: 'USB Microphone', groupId: 'g-c', audio: 'c' },
    { deviceId: 'out-laptop', kind: 'audiooutput', label: 'MacBook Pro Speakers', groupId: 'g-ol' },
    { deviceId: 'out-bt', kind: 'audiooutput', label: 'Party Speaker', groupId: 'g-ob' },
  ],
  present: ['mic-a', 'mic-b', 'mic-c', 'out-laptop', 'out-bt'],
  rates: {},
};
window.__fake.tracks = {};
window.__fake.persist = () => sessionStorage.setItem('__fake', JSON.stringify({ ...window.__fake, tracks: undefined }));
// The cue mics: a 220 Hz tone at -20 dBFS while the test "speaks" (window.__say), over noise at about -60 dBFS.
window.__cues = [];
window.__say = (sec) => {
  for (const gain of window.__cues) {
    const t0 = gain.context.currentTime;
    gain.gain.setValueAtTime(0.14, t0);
    gain.gain.setValueAtTime(0, t0 + sec);
  }
};
const cueSource = async (ctx, dest) => {
  const noise = ctx.createBuffer(1, 2 * 16000, 16000);
  const data = noise.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = (Math.random() * 2 - 1) * 0.0017;
  const hiss = ctx.createBufferSource();
  hiss.buffer = noise;
  hiss.loop = true;
  const tone = ctx.createOscillator();
  tone.frequency.value = 220;
  const gain = ctx.createGain();
  gain.gain.value = 0;
  tone.connect(gain).connect(dest);
  hiss.connect(dest);
  hiss.start();
  tone.start();
  window.__cues.push(gain);
  // Live before the page gets it: a context that starts late (a busy computer) would play a cue seconds after __say.
  await ctx.resume();
  while (ctx.currentTime === 0) await new Promise((resolve) => setTimeout(resolve, 10));
};
window.__clipboard = null;
window.__download = null;
window.__mics = []; // every mic the page opened: { id, autoGainControl }
window.__sink = null; // the output the page picked last: { id, ctx }

const kind = (d) => d.kind ?? 'audioinput';

const md = navigator.mediaDevices;
md.enumerateDevices = async () => {
  const f = window.__fake;
  const list = f.devices.filter((d) => f.present.includes(d.deviceId));
  const defaults = ['audioinput', 'audiooutput'].map((k) => list.find((d) => kind(d) === k)).filter(Boolean)
    .map((d) => ({ ...d, deviceId: 'default', label: `Default - ${d.label}` }));
  return [...defaults, ...list].map((d) => ({ deviceId: d.deviceId, kind: kind(d), label: d.label, groupId: d.groupId }));
};
md.getUserMedia = async ({ audio }) => {
  const f = window.__fake;
  const id = audio.deviceId?.exact ?? f.present.find((x) => kind(f.devices.find((d) => d.deviceId === x)) === 'audioinput');
  const dev = f.devices.find((d) => d.deviceId === id);
  if (!dev || kind(dev) !== 'audioinput' || !f.present.includes(id)) throw Object.assign(new Error('Requested device not found'), { name: 'NotFoundError' });
  window.__mics.push({ id, autoGainControl: audio.autoGainControl });
  const ctx = new AudioContext({ sampleRate: 16000 });
  const dest = ctx.createMediaStreamDestination();
  if (dev.audio === 'cue' && !f.silent?.includes(id)) await cueSource(ctx, dest);
  else {
    // A mic in f.silent sends digital silence: muted, or a Bluetooth headset whose mic macOS has stopped.
    const buffer = f.silent?.includes(id) ? ctx.createBuffer(1, 10 * 16000, 16000) : f.again ? overAndOver(AUDIO[dev.audio]) : AUDIO[dev.audio];
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.loop = LOOP || Boolean(f.again);
    src.connect(dest);
    // Looping (the stress tier), a mic plugged back in goes on where the meeting is, not from its start, so it stays in
    // step with the mics that kept playing (STRESS-DEV-01): every mic of the page keeps one clock, the audio clock of
    // the first one (Date.now() drifts from an audio clock by a fraction of a second in an hour).
    if (LOOP) {
      const first = window.__loopClock;
      const live = first && first.ctx.state !== 'closed';
      src.start(0, live ? (first.ctx.currentTime - first.at) % buffer.duration : 0);
      if (!live) window.__loopClock = { ctx, at: ctx.currentTime };
    } else src.start();
  }
  const [track] = dest.stream.getAudioTracks();
  const settings = track.getSettings.bind(track);
  // As Chromium has them for a mic with auto gain on: the setting is its processing's rate, the mic's own is only in the
  // capabilities, as the lower end of their range (measured with ROOM-11's 8 kHz devices, 2026-12-24).
  track.getSettings = () => ({ ...settings(), sampleRate: 48000 });
  track.getCapabilities = () => ({ sampleRate: { min: f.rates[id] ?? 48000, max: 48000 } });
  // The mic's audio context ends with its track: the page stops the track when it closes the capture, the test when
  // it unplugs the device. Left running, every opening of every mic held one of the 50 audio output streams Chromium
  // gives a process, for as long as the page lived; past that a new context gets none, reports "The AudioContext
  // encountered an error from the audio device or the WebAudio renderer" and stays suspended, and the page's capture
  // sent no audio (found with UI-NET-02 on 2026-12-20: a window that had opened its mics some twenty times). Not
  // while looping: there the first mic's context is the clock every mic plugged back in follows.
  if (!LOOP) {
    const stop = track.stop.bind(track);
    track.stop = () => {
      stop();
      if (ctx.state !== 'closed') ctx.close();
    };
  }
  f.tracks[id] = track;
  return dest.stream;
};

// Outputs: the page's choice is recorded and the sound goes nowhere ({ type: 'none' } still runs the audio graph).
// A tap on everything connected to that context's output lets the test measure the level.
const setSinkId = AudioContext.prototype.setSinkId;
AudioContext.prototype.setSinkId = async function (id) {
  const f = window.__fake;
  const dev = f.devices.find((d) => d.deviceId === id);
  if (id && (!dev || kind(dev) !== 'audiooutput' || !f.present.includes(id))) throw Object.assign(new Error('Requested device not found'), { name: 'NotFoundError' });
  await setSinkId.call(this, { type: 'none' });
  this.__tap = this.createAnalyser();
  window.__sink = { id, ctx: this };
};
const connect = AudioNode.prototype.connect;
AudioNode.prototype.connect = function (target, ...rest) {
  if (target instanceof AudioDestinationNode && target.context.__tap) connect.call(this, target.context.__tap);
  return connect.call(this, target, ...rest);
};
/** dBFS of what the picked output plays right now; null when nothing is playing there. */
window.__speakerLevel = () => {
  const sink = window.__sink;
  if (!sink || sink.ctx.state !== 'running') return null;
  const samples = new Float32Array(sink.ctx.__tap.fftSize);
  sink.ctx.__tap.getFloatTimeDomainData(samples);
  return 10 * Math.log10(samples.reduce((sum, x) => sum + x * x, 0) / samples.length + 1e-12);
};

navigator.clipboard.writeText = async (text) => (window.__clipboard = text);
const createObjectURL = URL.createObjectURL;
URL.createObjectURL = (blob) => {
  blob.text().then((t) => (window.__download = t));
  return createObjectURL(blob);
};
HTMLAnchorElement.prototype.click = function () {}; // don't actually save files
