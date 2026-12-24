// Temporary: does a recording that plays silence to the speaker slow down after 30 s, and what prevents it?
const { app, BrowserWindow, session, powerSaveBlocker } = require('electron');
const http = require('node:http');
const os = require('node:os');
async function measure() {
  const all = await navigator.mediaDevices.enumerateDevices();
  const mic = all.find((d) => d.kind === 'audioinput' && d.label.startsWith('Probe one')) ?? all.find((d) => d.kind === 'audioinput');
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: mic.deviceId }, channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  const contexts = {};
  for (const [name, level] of [['plays silence', 0], ['plays 1e-9', 1e-9]]) {
    const ctx = new AudioContext({ sampleRate: 16000 });
    await ctx.resume();
    const source = ctx.createMediaStreamSource(stream);
    source.connect(new GainNode(ctx, { gain: 0 })).connect(ctx.destination);
    if (level) { const o = new ConstantSourceNode(ctx, { offset: level }); o.connect(ctx.destination); o.start(); }
    contexts[name] = ctx;
  }
  const rows = Object.fromEntries(Object.keys(contexts).map((n) => [n, []]));
  let t = performance.now(), c = Object.values(contexts).map((x) => x.currentTime);
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 5000));
    const now = performance.now(), next = Object.values(contexts).map((x) => x.currentTime);
    Object.keys(contexts).forEach((n, k) => rows[n].push(((next[k] - c[k]) / ((now - t) / 1000)).toFixed(2)));
    t = now; c = next;
  }
  stream.getTracks().forEach((x) => x.stop());
  await Promise.all(Object.values(contexts).map((x) => x.close()));
  return `mic ${mic.label}\n` + Object.entries(rows).map(([n, r]) => `    ${n}, every 5 s: ${r.join(' ')}`).join('\n');
}
app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((_w, _p, ok) => ok(true));
  session.defaultSession.setPermissionCheckHandler(() => true);
  const server = http.createServer((_q, a) => a.setHeader('content-type', 'text/html').end('<title>clock</title>')).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const win = new BrowserWindow({ show: true, webPreferences: { backgroundThrottling: false } });
  await win.loadURL(`http://127.0.0.1:${server.address().port}/`);
  for (const awake of [false, true]) {
    if (awake) powerSaveBlocker.start('prevent-app-suspension');
    console.log(`${new Date().toISOString().slice(11, 19)} load ${os.loadavg()[0].toFixed(1)}${awake ? ', kept from sleeping' : ''}: ${await win.webContents.executeJavaScript(`(${measure})().catch((e) => String(e))`, true)}`);
  }
  app.exit(0);
});
