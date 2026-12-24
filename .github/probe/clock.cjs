// Temporary: how fast each kind of audio context runs next to the wall clock (1.00 = real time).
const { app, BrowserWindow, session } = require('electron');
const http = require('node:http');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
async function measure({ sink, rate, mics, cables, ms }) {
  const all = await navigator.mediaDevices.enumerateDevices();
  const id = (kind, label) => all.find((d) => d.kind === kind && d.deviceId !== 'default' && d.label.startsWith(label))?.deviceId;
  const open = [];
  const make = (o) => { const ctx = new AudioContext(o); open.push(ctx); return ctx; };
  const ctx = make({ ...(rate && { sampleRate: rate }), ...(sink !== undefined && { sinkId: sink }) });
  const streams = [];
  for (const label of mics) {
    const deviceId = id('audioinput', label);
    if (!deviceId) return `no mic ${label}: ${all.map((d) => `${d.kind} ${d.label}`).join(', ')}`;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: deviceId }, channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    streams.push(stream);
    ctx.createMediaStreamSource(stream).connect(ctx.destination);
  }
  for (const label of cables) {
    const c = make({ sampleRate: 48000, latencyHint: 'playback', sinkId: id('audiooutput', label) });
    const o = new OscillatorNode(c, { frequency: 200 }); o.connect(new GainNode(c, { gain: 0.05 })).connect(c.destination); o.start();
  }
  await Promise.all(open.map((c) => c.resume()));
  await new Promise((r) => setTimeout(r, 700));
  const t0 = performance.now(), c0 = open.map((c) => c.currentTime);
  await new Promise((r) => setTimeout(r, ms));
  const wall = (performance.now() - t0) / 1000;
  const out = open.map((c, i) => ((c.currentTime - c0[i]) / wall).toFixed(2));
  streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
  await Promise.all(open.map((c) => c.close()));
  return `recording ${out[0]}${cables.length ? ` players ${out.slice(1).join(' ')}` : ''}`;
}
app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((_w, _p, ok) => ok(true));
  session.defaultSession.setPermissionCheckHandler(() => true);
  const server = http.createServer((_q, a) => a.setHeader('content-type', 'text/html').end('<title>clock</title>')).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
  await win.loadURL(`http://127.0.0.1:${server.address().port}/`);
  const none = { type: 'none' };
  const A = ['Probe one', 'Probe two'], C = ['BlackHole 2ch', 'BlackHole 16ch'];
  const cases = {
    'speaker, no mic': { mics: [], cables: [] },
    'NO speaker, no mic': { sink: none, mics: [], cables: [] },
    'speaker, 2 mics': { mics: A, cables: [] },
    'speaker, 2 plain mics': { mics: C, cables: [] },
    'NO speaker, 2 mics': { sink: none, mics: A, cables: [] },
    'speaker, 2 mics, 2 players': { mics: A, cables: C },
    'NO speaker, 2 mics, 2 players': { sink: none, mics: A, cables: C },
    'speaker at 48 kHz, 2 mics, 2 players': { rate: 48000, mics: A, cables: C },
  };
  for (let round = 1; round <= Number(process.env.ROUNDS || 3); round++) {
    for (const [name, c] of Object.entries(cases)) {
      const said = await win.webContents.executeJavaScript(`(${measure})(${JSON.stringify({ rate: 16000, ms: 5000, ...c })}).catch((e) => String(e))`, true);
      console.log(`${new Date().toISOString().slice(11, 19)} load ${os.loadavg()[0].toFixed(0)} | ${name}: ${said}`);
    }
  }
  app.exit(0);
});
