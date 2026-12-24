// Temporary: which outputs reach which inputs on this computer, as Chromium sees them.
const { app, BrowserWindow, session, systemPreferences } = require('electron');
const http = require('node:http');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
setTimeout(() => { console.log('PROBE gave up after 100 s'); app.exit(2); }, 100000);
app.whenReady().then(async () => {
  if (process.platform !== 'linux') console.log('PROBE mic access:', systemPreferences.getMediaAccessStatus('microphone'));
  session.defaultSession.setPermissionRequestHandler((w, p, cb) => cb(true));
  session.defaultSession.setPermissionCheckHandler(() => true);
  const server = http.createServer((q, r) => r.end('<!doctype html><title>probe</title>')).listen(0, '127.0.0.1', async () => {
    const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
    win.webContents.on('console-message', (e) => console.log('PROBE', e.message));
    await win.loadURL(`http://127.0.0.1:${server.address().port}/`);
    await win.webContents.executeJavaScript(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const all = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind !== 'videoinput');
      for (const d of all) console.log(d.kind + ': ' + d.label + ' [' + d.deviceId.slice(0, 8) + ']');
      const real = (kind) => all.filter((d) => d.kind === kind && !['default', 'communications'].includes(d.deviceId));
      const ears = [];
      for (const d of real('audioinput')) {
        try {
          const t0 = performance.now();
          const stream = await Promise.race([navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: d.deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false } }), sleep(20000).then(() => { throw new Error('no answer in 20 s'); })]);
          const ctx = new AudioContext();
          const an = ctx.createAnalyser(); an.fftSize = 8192;
          ctx.createMediaStreamSource(stream).connect(an);
          const s = stream.getAudioTracks()[0].getSettings();
          console.log('opened ' + d.label + ' in ' + Math.round(performance.now() - t0) + ' ms, ' + s.sampleRate + ' Hz, ' + s.channelCount + ' ch');
          ears.push([d.label, an]);
        } catch (e) { console.log('could not open ' + d.label + ': ' + e); }
      }
      for (const d of real('audiooutput')) {
        try {
          const ctx = new AudioContext({ sinkId: d.deviceId });
          const osc = ctx.createOscillator(); osc.frequency.value = 440;
          const g = ctx.createGain(); g.gain.value = 0.1; osc.connect(g).connect(ctx.destination); osc.start();
          await Promise.race([ctx.resume(), sleep(3000)]);
          await sleep(1200);
          const heard = ears.map(([label, an]) => { const x = new Float32Array(an.fftSize); an.getFloatTimeDomainData(x); return label + ' ' + Math.round(20 * Math.log10(Math.max(1e-9, Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length)))) + ' dB'; });
          console.log('440 Hz at -23 dB on ' + d.label + ' (' + ctx.state + '): ' + heard.join(' | '));
          await ctx.close(); await sleep(300);
        } catch (e) { console.log('could not play on ' + d.label + ': ' + e); }
      }
    })()`).catch((e) => console.log('PROBE failed', e));
    app.exit(0);
  });
});
