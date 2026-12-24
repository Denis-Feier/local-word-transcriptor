// The voices of the virtual room on a Mac and on Windows (cables.ts starts it): a hidden Electron window that plays each
// person's sound into their own virtual cable, all at the same moment, and records what a speaker's cable carries.
// Chromium's own sound code runs on both systems, so no other program has to be installed for it.
//
// Messages from cables.ts: { id, do: 'play' | 'stop' | 'forget' | 'hum' | 'listen' | 'heard' | 'outputs', … }; each is answered with
// { id, ok, value } or { id, error }, and a sound that has ended with { ended: <its number> }.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const fs = require('node:fs');
const http = require('node:http');

/** Runs in the window. */
function deck() {
  const RATE = 16000;
  const LEAD = 0.3; // s from the order to the first sample, so that every cable starts together
  const contexts = new Map(); // one per cable, open from its first sound to the end
  const playing = new Map();
  const listening = new Map();
  let humming = [];
  const find = async (kind, label) => {
    const all = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === kind && !['default', 'communications'].includes(d.deviceId));
    const device = all.find((d) => d.label.startsWith(label));
    if (!device) throw new Error(`no ${kind} ${label}: ${all.map((d) => d.label).join(', ') || 'none at all'}`);
    return device.deviceId;
  };
  const open = async (label) => {
    let ctx = contexts.get(label);
    if (!ctx || ctx.state === 'closed') {
      ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'playback', sinkId: await find('audiooutput', label) });
      await ctx.resume();
      contexts.set(label, ctx);
    }
    return ctx;
  };
  /** A device that was just plugged in takes a moment to be listed. */
  const context = async (label) => {
    for (let tries = 0; ; tries++) {
      try {
        return await open(label);
      } catch (err) {
        if (tries === 20) throw err;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  };
  /** The n-th channel of a file (16 kHz, interleaved) into the n-th cable; a cable of null hears nothing. */
  const sources = async ({ file, cables, loop }) => {
    const frames = new Float32Array(await (await fetch(`/sound?${encodeURIComponent(file)}`)).arrayBuffer());
    const length = Math.floor(frames.length / cables.length);
    const all = [];
    for (const [n, cable] of cables.entries()) {
      if (!cable) continue;
      const ctx = await context(cable);
      const buffer = new AudioBuffer({ length, sampleRate: RATE, numberOfChannels: 1 });
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < length; i++) channel[i] = frames[i * cables.length + n];
      const source = new AudioBufferSourceNode(ctx, { buffer, loop });
      source.connect(ctx.destination);
      all.push(source);
    }
    return all;
  };
  const start = (all) => {
    for (const source of all) source.start(source.context.currentTime + LEAD);
    return Date.now() + (LEAD + Math.max(0, ...all.map((s) => s.context.outputLatency || 0))) * 1000;
  };
  return {
    outputs: async () => (await navigator.mediaDevices.enumerateDevices()).map((d) => `${d.kind}: ${d.label}`),
    play: async ({ number, file, cables }) => {
      const all = await sources({ file, cables, loop: false });
      const from = start(all);
      playing.set(number, all);
      Promise.all(all.map((s) => new Promise((resolve) => (s.onended = resolve)))).then(() => window.deckEnded(number));
      return from;
    },
    /** A cable that was taken out: opened anew when it is back. */
    forget: async ({ cable }) => {
      const ctx = contexts.get(cable);
      contexts.delete(cable);
      await ctx?.close().catch(() => {});
    },
    stop: async ({ number }) => playing.get(number)?.forEach((s) => s.stop()),
    hum: async ({ file, cables }) => {
      const before = humming;
      humming = await sources({ file, cables, loop: true });
      start(humming);
      for (const s of before) if (s.context.state !== 'closed') s.stop(s.context.currentTime + LEAD);
    },
    listen: async ({ number, cable }) => {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: await find('audioinput', cable) }, echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
      const ctx = new AudioContext({ sampleRate: RATE });
      const tap = ctx.createScriptProcessor(1024, 1, 1);
      const parts = [];
      const from = await new Promise((resolve) => {
        tap.onaudioprocess = ({ inputBuffer }) => {
          parts.push(inputBuffer.getChannelData(0).slice());
          resolve(Date.now() - inputBuffer.duration * 1000); // the first call counts
        };
        ctx.createMediaStreamSource(stream).connect(tap).connect(ctx.destination);
      });
      listening.set(number, { stream, ctx, parts });
      return from;
    },
    heard: async ({ number }) => {
      const { stream, ctx, parts } = listening.get(number);
      listening.delete(number);
      stream.getTracks().forEach((track) => track.stop());
      await ctx.close();
      const bytes = new Uint8Array(await new Blob(parts).arrayBuffer());
      const text = []; // base64, piece by piece
      for (let at = 0; at < bytes.length; at += 30000) text.push(btoa(String.fromCharCode(...bytes.subarray(at, at + 30000))));
      return text.join('');
    },
  };
}

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('no-proxy-server');
app.on('window-all-closed', () => app.exit());
process.on('disconnect', () => app.exit()); // the test is gone
app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(true));
  session.defaultSession.setPermissionCheckHandler(() => true);
  session.defaultSession.setSpellCheckerLanguages([]);
  const server = http.createServer((request, response) => {
    if (request.url.startsWith('/sound?')) return fs.createReadStream(decodeURIComponent(request.url.slice('/sound?'.length))).pipe(response);
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end(`<!doctype html><title>The room's voices</title><script>window.deck = (${deck})()</script>`);
  });
  server.listen(0, '127.0.0.1', async () => {
    const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false, contextIsolation: false, nodeIntegration: true } });
    ipcMain.on('ended', (_event, number) => process.send({ ended: number }));
    await win.loadURL(`http://127.0.0.1:${server.address().port}/`);
    await win.webContents.executeJavaScript(`window.deckEnded = (number) => require('electron').ipcRenderer.send('ended', number); true`);
    process.on('message', async ({ id, do: what, ...args }) => {
      try {
        process.send({ id, value: await win.webContents.executeJavaScript(`window.deck[${JSON.stringify(what)}](${JSON.stringify(args)})`) });
      } catch (err) {
        process.send({ id, error: err.message });
      }
    });
    process.send({ id: 0 }); // ready
  });
});
