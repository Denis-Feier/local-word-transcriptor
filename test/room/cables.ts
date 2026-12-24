// The room's sound on a Mac and on Windows, as sound.ts is on Linux: virtual cables, which carry what is played into one
// end to a microphone at the other. The systems' own sound, device lists and permissions are in between, as with real
// microphones. The cables are drivers, so they have to be installed first, on a computer that is there for tests only:
//
//   Mac       brew install --cask blackhole-2ch blackhole-16ch blackhole-64ch   (then: sudo killall coreaudiod)
//   Windows   VB-CABLE and Hi-Fi Cable, vb-audio.com                             (scripts: .github/actions/cables)
//
// On a Mac a microphone gets the name the test gives it (devices.swift); on Windows it has its cable's own, micNames().
// There are two cables on Windows, so two microphones.
import { execFile, spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import { SR } from '../helpers.ts';
import type { Listening, Mix, Playing, Sound } from './sound.ts';

const HERE = path.resolve(import.meta.dirname);
const run = promisify(execFile);
const MAC = process.platform === 'darwin';

/** The computer's cables: what goes into `input` comes out of the microphone `output`. */
const CABLES = MAC
  ? [2, 16, 64].map((n) => ({ input: `BlackHole ${n}ch`, output: `BlackHole ${n}ch`, id: `BlackHole${n}ch_UID` }))
  : [
      { input: 'CABLE Input', output: 'CABLE Output (VB-Audio Virtual Cable)', id: 'VB-Audio Virtual Cable' },
      { input: 'Hi-Fi Cable Input', output: 'Hi-Fi Cable Output (VB-Audio Hi-Fi Cable)', id: 'VB-Audio Hi-Fi Cable' },
    ];

const powershell = (script: string) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true }).then(({ stdout }) => stdout.trim());

/** What the app calls the microphones at seats 1, 2…: as the test names them on a Mac, the cables' own names on Windows. */
export const micNames = (names: string[]) => (MAC ? names : CABLES.map((cable) => cable.output));

type Answer = { id?: number, value?: unknown, error?: string, ended?: number };

export class Cables implements Sound {
  readonly env = {}; // the system's own sound: the app needs no telling
  private readonly dir: string;
  private readonly tool: string; // devices.swift, compiled
  private readonly player: ChildProcess;
  private readonly waiting = new Map<number, { resolve: (value: any) => void, reject: (err: Error) => void }>();
  private readonly ends = new Map<number, () => void>();
  private readonly plugged = new Map<string, number>(); // a device's name and its cable
  private humming: Mix | null = null;
  private asked = 0;
  private sounds = 0;

  /** Why this computer cannot have one; null when it can. */
  static missing(): string | null {
    if (process.platform !== 'darwin' && process.platform !== 'win32') return 'it is for a Mac and Windows';
    if (process.env.GITHUB_ACTIONS !== 'true') return 'on a Mac or Windows it changes the computer’s sound devices, so it runs on GitHub’s only';
    const drivers = MAC
      ? fs.readdirSync('/Library/Audio/Plug-Ins/HAL').filter((name) => name.startsWith('BlackHole')).length
      : Number(spawnSync('powershell.exe', ['-NoProfile', '-Command', `@(Get-PnpDevice -Class MEDIA -PresentOnly | Where-Object FriendlyName -like 'VB-Audio*').Count`], { encoding: 'utf8' }).stdout);
    return drivers >= CABLES.length ? null : `${drivers} of ${CABLES.length} virtual cables installed (test/room/cables.ts)`;
  }

  static async start(dir: string): Promise<Cables> {
    fs.mkdirSync(dir, { recursive: true });
    const tool = path.join(dir, 'devices');
    if (MAC) await run('swiftc', ['-O', '-o', tool, path.join(HERE, 'devices.swift')]);
    const cables = new Cables(dir, tool);
    await new Promise<void>((resolve, reject) => {
      cables.waiting.set(0, { resolve, reject });
      setTimeout(() => reject(new Error('the voices did not start within 60 s')), 60000).unref();
    });
    return cables;
  }

  private constructor(dir: string, tool: string) {
    this.dir = dir;
    this.tool = tool;
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const electron = createRequire(import.meta.url)('electron') as unknown as string; // the path to its program
    this.player = spawn(electron, [path.join(HERE, 'player.cjs')], { env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    this.player.on('message', ({ id, value, error, ended }: Answer) => {
      if (ended !== undefined) return this.ends.get(ended)?.();
      const asked = this.waiting.get(id as number);
      this.waiting.delete(id as number);
      if (error) asked?.reject(new Error(error));
      else asked?.resolve(value);
    });
    this.player.once('exit', (code) => {
      for (const { reject } of this.waiting.values()) reject(new Error(`the voices ended (code ${code})`));
      for (const end of this.ends.values()) end();
    });
  }

  private ask<T>(what: string, args: object = {}): Promise<T> {
    const id = ++this.asked;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.player.send({ id, do: what, ...args });
    });
  }

  /** Every device Chromium sees here, for whoever reads a failure. */
  devices = () => this.ask<string[]>('outputs');

  /** A mic at seat 1, 2…. On Windows it is there from the start: this plugs it in again after unplug(). */
  async plugMic(name: string, seat: number) {
    if (MAC) await run(this.tool, ['add', name, CABLES[seat - 1].id]);
    else await this.driver(seat, 'Enable');
    this.plugged.set(name, seat);
    if (!MAC && this.humming) await this.hiss(); // into this mic again
  }

  /** Taken away while in use, as when its cable is pulled. */
  async unplug(name: string) {
    const seat = this.plugged.get(name);
    if (!seat) throw new Error(`${name} is not plugged in`);
    this.plugged.delete(name);
    if (MAC) return void (await run(this.tool, ['remove', name])); // its cable stays
    await this.driver(seat, 'Disable');
    await this.ask('forget', { cable: CABLES[seat - 1].input });
  }

  private driver = (seat: number, what: 'Enable' | 'Disable') =>
    powershell(`Get-PnpDevice -Class MEDIA | Where-Object FriendlyName -eq '${CABLES[seat - 1].id}' | ${what}-PnpDevice -Confirm:$false -ErrorAction Stop`);

  /** Sound for the mics: the n-th signal (16 kHz) is what seat n hears. */
  mix(signals: Float32Array[]): Mix {
    const frames = new Float32Array(Math.max(...signals.map((x) => x.length)) * signals.length);
    signals.forEach((signal, seat) => signal.forEach((x, i) => (frames[i * signals.length + seat] = x)));
    const file = path.join(this.dir, `mix-${++this.sounds}.raw`);
    fs.writeFileSync(file, frames);
    return { file, seats: signals.length };
  }

  /** The cables of the first seats; none where the mic is unplugged, as nothing can be played into it. */
  private into = (seats: number) => Array.from({ length: seats }, (_, i) => (MAC || [...this.plugged.values()].includes(i + 1) ? CABLES[i].input : null));

  /** Let the mics hear it, from now on. */
  async play({ file, seats }: Mix): Promise<Playing> {
    const number = ++this.asked;
    const done = new Promise<void>((resolve) => this.ends.set(number, resolve));
    const from = (await this.ask<number>('play', { number, file, cables: this.into(seats) })) - performance.timeOrigin;
    return { from, done, stop: () => void this.ask('stop', { number }).catch(() => {}) };
  }

  /** The noise each seat's mic hears all the time, dBFS, until the next hum(). */
  async hum(levels: number[]) {
    this.humming = this.mix(levels.map((level) => Float32Array.from({ length: 10 * SR }, () => (Math.random() * 2 - 1) * Math.sqrt(3) * 10 ** (level / 20))));
    await this.hiss();
  }

  private async hiss() {
    const { file, seats } = this.humming as Mix;
    await this.ask('hum', { file, cables: this.into(seats) });
  }

  /** Record what the mic at a seat hears, the app or not. */
  async listen(seat: number): Promise<Listening> {
    const number = ++this.asked;
    const from = (await this.ask<number>('listen', { number, cable: CABLES[seat - 1].output })) - performance.timeOrigin;
    return {
      stop: async () => {
        const heard = Buffer.from(await this.ask<string>('heard', { number }), 'base64');
        return { samples: new Float32Array(heard.buffer.slice(heard.byteOffset, heard.byteOffset + (heard.length & ~3))), from };
      },
    };
  }

  async stop() {
    if (MAC) for (const name of this.plugged.keys()) await run(this.tool, ['remove', name]).catch(() => {});
    this.player.disconnect();
  }
}
