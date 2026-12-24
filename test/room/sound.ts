// The room's sound: a sound card made of software (PulseAudio's null sinks), so the real app opens real devices and a
// test decides what they hear, when they are unplugged, and what comes out of the speaker. It is a sound server of its
// own, reached only through `env`: the computer's own microphones, speakers and sound settings are never touched.
//
//   the air    one four-channel sink; what play() plays on channel n is what the n-th mic hears
//   a mic      a source on one channel of the air (module-remap-source: Chromium does not list a sink's own monitor)
//   a speaker  a sink; the mics hear it too, as quiet as `heardDb` says, as in a room
import { execFile, spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { SR, sleep } from '../helpers.ts';

const SEATS = 4; // the most mics the app takes
const channels = Array.from({ length: SEATS }, (_, i) => `aux${i}`).join(',');

/** Sound on its way to the mics. */
export interface Playing {
  /** Its first sample is in the air about now (performance.now()). */
  from: number;
  /** Resolves when the last sample has been heard. */
  done: Promise<void>;
  stop(): void;
}

/** Everything that comes out of a speaker, from listen() to stop(). */
export interface Listening {
  /** 16 kHz, mono; `from` is when its first sample was played (performance.now()), to within some 30 ms. */
  stop(): Promise<{ samples: Float32Array, from: number }>;
}

/** Sound for the mics, ready to play: a file with a channel per seat. */
export interface Mix {
  file: string;
  seats: number;
}

/** What every room needs of its sound. On a Mac and on Windows it is virtual cables (cables.ts). */
export interface Sound {
  /** What the app has to be told to use it. */
  readonly env: Record<string, string>;
  plugMic(name: string, seat: number): Promise<void>;
  unplug(name: string): Promise<void>;
  mix(signals: Float32Array[]): Mix;
  play(mix: Mix): Promise<Playing>;
  hum(levels: number[]): Promise<void>;
  stop(): void | Promise<void>;
}

export class SoundCard implements Sound {
  readonly env: Record<'PULSE_SERVER' | 'PULSE_RUNTIME_PATH' | 'PULSE_CONFIG', string>;
  private readonly dir: string;
  private readonly server: ChildProcess;
  private mixes = 0;
  private humming: ChildProcess | null = null;
  private readonly plugged = new Map<string, string[]>(); // a device and the modules it is made of
  private readonly children = new Set<ChildProcess>();

  /** Why this computer cannot have one; null when it can. */
  static missing(): string | null {
    if (process.platform !== 'linux') return 'it needs PulseAudio on Linux';
    const without = ['pulseaudio', 'pactl', 'pacat'].filter((name) => spawnSync(name, ['--version']).error);
    return without.length ? `${without.join(', ')} not installed (apt install pulseaudio pulseaudio-utils)` : null;
  }

  /**
   * rate: what the devices record and play at. It is the whole card's, as Chromium asks PulseAudio for the server's rate
   * and not for each device's; 8000 is an old Bluetooth headset during a call.
   */
  static async start(dir: string, { rate = 48000 }: { rate?: number } = {}): Promise<SoundCard> {
    fs.mkdirSync(dir, { recursive: true });
    const card = new SoundCard(dir, rate);
    for (const t0 = Date.now(); ; await sleep(100)) {
      try {
        await card.pactl('info');
        break;
      } catch (err) {
        if (Date.now() - t0 > 10000) throw new Error(`PulseAudio did not start: ${fs.readFileSync(path.join(dir, 'pulse.log'), 'utf8').slice(-600)}`, { cause: err });
      }
    }
    await card.pactl('load-module', 'module-null-sink', 'sink_name=air', `channels=${SEATS}`, `channel_map=${channels}`, 'sink_properties=device.description=air');
    // Someone always listens closely: left alone for a moment (the app reopening its mics), a null sink runs up to 2 s
    // ahead, and the mics then hear what is played that much later.
    card.child('pacat', ['--record', '--device=air.monitor', '--latency-msec=20', '--raw']).stdout?.resume();
    return card;
  }

  private constructor(dir: string, rate: number) {
    this.dir = dir;
    const socket = path.join(dir, 'pulse.sock');
    this.env = { PULSE_SERVER: `unix:${socket}`, PULSE_RUNTIME_PATH: path.join(dir, 'pulse'), PULSE_CONFIG: path.join(dir, 'pulse.conf') };
    fs.writeFileSync(this.env.PULSE_CONFIG, `default-sample-rate = ${rate}\nalternate-sample-rate = ${rate}\n`);
    fs.mkdirSync(this.env.PULSE_RUNTIME_PATH, { recursive: true, mode: 0o700 });
    const log = fs.openSync(path.join(dir, 'pulse.log'), 'w');
    this.server = spawn('pulseaudio', ['-n', '--daemonize=no', '--use-pid-file=no', '--exit-idle-time=-1', '--disable-shm=yes', '-L', `module-native-protocol-unix socket=${socket} auth-anonymous=1`,
      '-L', `module-cli-protocol-unix socket=${path.join(this.env.PULSE_RUNTIME_PATH, 'cli')}`],
      // No D-Bus: a server takes a name on the desktop session's bus, and a second one there (another room's, or the
      // computer's own) ends at once with "D-Bus name org.PulseAudio1 already taken" (GitHub's Ubuntu, 2026-12-24).
      { env: { ...process.env, ...this.env, HOME: dir, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/dev/null' }, stdio: ['ignore', log, log] });
    fs.closeSync(log);
  }

  private async pactl(...args: string[]) {
    return (await promisify(execFile)('pactl', args, { env: { ...process.env, ...this.env } })).stdout.trim();
  }

  private async plug(name: string, ...modules: string[][]) {
    if (this.plugged.has(name)) throw new Error(`${name} is plugged in already`);
    const loaded: string[] = [];
    this.plugged.set(name, loaded);
    for (const module of modules) loaded.push(await this.pactl('load-module', ...module));
  }

  /** What Chromium calls the device; quoted for PulseAudio's module arguments. */
  private described = (kind: 'sink' | 'source', name: string) => `${kind}_properties=device.description="${name.replaceAll(' ', '\\ ')}"`;
  private id = (name: string) => name.replace(/\W+/g, '_');

  /** A mic at seat 1–4. */
  async plugMic(name: string, seat: number) {
    await this.plug(name, ['module-remap-source', 'master=air.monitor', `source_name=${this.id(name)}`, 'channels=1', `master_channel_map=aux${seat - 1}`, 'channel_map=mono', 'remix=no', this.described('source', name)]);
  }

  /** A speaker in the room. heardDb: how loud the mics hear it (0: as loud as it plays); null: not at all. */
  async plugSpeaker(name: string, { heardDb = null }: { heardDb?: number | null } = {}) {
    const id = this.id(name);
    await this.plug(name, ['module-null-sink', `sink_name=${id}`, 'channels=2', this.described('sink', name)],
      ...(heardDb === null ? [] : [['module-loopback', `source=${id}.monitor`, 'sink=air', 'latency_msec=20', 'channels=1', 'channel_map=mono', 'remix=yes', 'source_dont_move=yes', 'sink_dont_move=yes']]));
    if (heardDb === null) return;
    const loopback = this.plugged.get(name)?.at(-1);
    const inputs = await this.pactl('list', 'sink-inputs');
    const input = inputs.split(/^Sink Input #/m).find((block) => block.includes(`Owner Module: ${loopback}\n`))?.match(/^\d+/)?.[0];
    if (!input) throw new Error(`the mics do not hear ${name}: ${inputs}`);
    await this.pactl('set-sink-input-volume', input, `${heardDb}dB`);
  }

  /**
   * Taken away while in use, as when its cable is pulled or it is switched off. What plays on a speaker ends with it,
   * as on a Mac or on Windows; PulseAudio alone would move it to the computer's default speaker, and Chromium would then
   * go on using that stream when the speaker is back (seen 2026-12-24).
   */
  async unplug(name: string) {
    const modules = this.plugged.get(name);
    if (!modules) throw new Error(`${name} is not plugged in`);
    const table = async (what: string) => (await this.pactl('list', 'short', what)).split('\n').map((line) => line.split('\t'));
    const sink = (await table('sinks')).find(([, id]) => id === this.id(name))?.[0];
    for (const [stream, on] of await table('sink-inputs')) if (sink && on === sink) await this.end(stream);
    this.plugged.delete(name);
    for (const module of modules.reverse()) await this.pactl('unload-module', module);
  }

  /** End a stream, as when its device is gone: pactl cannot, PulseAudio's own command socket can. */
  private end(stream: string) {
    return new Promise<void>((resolve, reject) => {
      const cli = net.connect(path.join(this.env.PULSE_RUNTIME_PATH, 'cli'), () => cli.end(`kill-sink-input ${stream}\n`));
      cli.once('error', reject);
      cli.once('close', () => resolve());
      cli.resume();
    });
  }

  /** The computer's own choice: what "System default" is in the app. */
  async makeDefault(kind: 'mic' | 'speaker', name: string) {
    await this.pactl(kind === 'mic' ? 'set-default-source' : 'set-default-sink', this.id(name));
  }

  /**
   * Sound for the mics, ready to play: the n-th signal (16 kHz) is what seat n hears. A file, so that the player never
   * waits for this process, which may be busy with another room.
   */
  mix(signals: Float32Array[]): Mix {
    const frames = new Float32Array(Math.max(...signals.map((x) => x.length)) * SEATS);
    for (let seat = 0; seat < signals.length; seat++) for (let i = 0; i < signals[seat].length; i++) frames[i * SEATS + seat] = signals[seat][i];
    const file = path.join(this.dir, `mix-${++this.mixes}.raw`);
    fs.writeFileSync(file, frames);
    return { file, seats: SEATS };
  }

  /** Let the mics hear it, from now on. */
  async play({ file }: Mix): Promise<Playing> {
    const player = this.child('pacat', ['--playback', '--device=air', '--format=float32le', `--rate=${SR}`, `--channels=${SEATS}`, `--channel-map=${channels}`, '--latency-msec=60', '--raw', file]);
    const from = performance.now() + 60;
    const done = new Promise<void>((resolve) => player.once('exit', () => resolve()));
    return { from, done, stop: () => player.kill() };
  }

  /**
   * The noise each seat's mic hears all the time, dBFS, until the next hum(). No real mic ever sends perfect silence:
   * without it the app took the room for quieter than it is at the start of every talk, and gave a first word to the
   * wrong mic (seen 2026-12-24).
   */
  async hum(levels: number[]) {
    const before = this.humming;
    const { file } = this.mix(levels.map((level) => Float32Array.from({ length: 10 * SR }, () => (Math.random() * 2 - 1) * Math.sqrt(3) * 10 ** (level / 20))));
    // The file again and again, until pacat is stopped: no help needed from this process, which may be busy.
    this.humming = this.child('bash', ['-c', `exec pacat --playback --device=air --format=float32le --rate=${SR} --channels=${SEATS} --channel-map=${channels} --latency-msec=500 --raw < <(while cat "$0"; do :; done)`, file]);
    before?.kill();
  }

  /** Hear a speaker, whoever plays on it; 'air' is what the mics hear. */
  async listen(speaker: string): Promise<Listening> {
    const heard: Buffer[] = [];
    const recorder = this.child('pacat', ['--record', `--device=${this.id(speaker)}.monitor`, '--format=float32le', `--rate=${SR}`, '--channels=1', '--latency-msec=50', '--raw']);
    const from = await new Promise<number>((resolve, reject) => {
      recorder.stdout?.on('data', (data: Buffer) => {
        heard.push(data);
        resolve(performance.now() - (data.length / 4 / SR) * 1000); // the first call counts
      });
      recorder.once('exit', () => reject(new Error(`could not listen to ${speaker}`)));
    }); // a sink with nothing to play plays silence, so data comes at once
    return {
      stop: async () => {
        await sleep(150); // what is still on its way
        recorder.kill();
        const all = Buffer.concat(heard);
        return { samples: new Float32Array(all.buffer.slice(all.byteOffset, all.byteOffset + (all.length & ~3))), from };
      },
    };
  }

  private child(command: string, args: string[]) {
    const child = spawn(command, args, { env: { ...process.env, ...this.env }, stdio: ['ignore', 'pipe', 'ignore'] });
    this.children.add(child);
    child.once('exit', () => this.children.delete(child));
    return child;
  }

  stop() {
    for (const child of this.children) child.kill();
    this.server.kill();
  }
}
