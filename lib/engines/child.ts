/**
 * Runs an engine that would load its model into the server's own process (sherpa-onnx, transcribe.cpp) in a Node
 * process of its own (#102). Unloading the model ends that process, so all it took goes back to the system at once.
 * In the server's process it did not: a sherpa-onnx recognizer's memory waited for V8 to collect its handle, and what
 * the native libraries freed stayed with the allocator, ~150 MB after Parakeet Redux and Qwen3-ASR (STRESS-ENG-03).
 *
 * The engine in that process is the same class the server would build (`module`, `exported`, `options`): the process
 * loads it, transcribes with it and says where it runs. A crash there no longer takes the server down: its exit is
 * reported like a model process's (onCrash, before the request it was serving fails, #45), so the transcriber starts
 * it again and sends the sentence once more.
 */
import { fork } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChildProcess } from 'node:child_process';
import type { Engine, OnCrash, TranscribeOptions, TranscribeResult } from '../../types/engine.ts';
import type { ChildAnswer, ChildEngineSpec, ChildRequest, ChildState } from './child-host.ts';

export type { ChildEngineSpec } from './child-host.ts';

const HOST = path.join(path.dirname(fileURLToPath(import.meta.url)), 'child-host.ts');
// After unload() asks the process to end, it is killed if it is still there after this long.
const EXIT_WAIT_MS = 3000;

type Waiting = { resolve: (answer: ChildAnswer & { ok: true }) => void; reject: (err: Error) => void };

export class ChildEngine implements Engine {
  supportsPrompt = false;
  device: string | null = null;
  fallback: string | null = null;
  /** kill() was called (the server is exiting, #62): no process is started after it. */
  killed = false;
  child: ChildProcess | null = null;
  name: string;
  spec: ChildEngineSpec;
  onCrash: OnCrash | undefined;
  host: string;
  #ready = false;
  #next = 0;
  #waiting = new Map<number, Waiting>();

  /** name: for messages ("Parakeet Redux"); host: the process's script, which a test may replace. */
  constructor({ name, spec, onCrash, host = HOST }: { name: string; spec: ChildEngineSpec; onCrash?: OnCrash | undefined; host?: string }) {
    this.name = name;
    this.spec = spec;
    this.onCrash = onCrash;
    this.host = host;
  }

  async load() {
    if (this.killed) throw new Error(`${this.name} was not loaded: the server is stopping`);
    // The desktop app runs the server in Electron, whose binary runs scripts as Node only when told to.
    const env = process.versions.electron ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' } : process.env;
    // No flags of the server's (a test's heap limits): the process's heap is its own. Its log goes where the server's does.
    const child = fork(this.host, [], { serialization: 'advanced', execArgv: [], env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    this.child = child;
    child.on('message', (answer: ChildAnswer) => this.#answer(answer));
    child.on('error', (err) => this.#ended(child, `${this.name} could not be started: ${err.message}`));
    child.on('exit', (code, signal) => this.#ended(child, `${this.name} stopped (${signal ?? `code ${code}`}).`));
    try {
      this.#took(await this.#ask({ type: 'load', ...this.spec }));
    } catch (err) {
      await this.unload();
      throw err;
    }
    this.#ready = true;
  }

  async transcribe(samples: Float32Array, opts: TranscribeOptions = {}): Promise<TranscribeResult> {
    const answer = await this.#ask({ type: 'transcribe', samples, opts });
    this.#took(answer); // a transcribe.cpp model moves to the CPU when the GPU fails on a sentence
    return answer.result as TranscribeResult;
  }

  /** Ends the process: the model's memory goes with it. */
  async unload() {
    const child = this.child;
    this.child = null;
    this.#ready = false;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    let timer: NodeJS.Timeout | undefined;
    const gone = await Promise.race([exited.then(() => true), new Promise<boolean>((resolve) => (timer = setTimeout(resolve, EXIT_WAIT_MS, false)))]);
    clearTimeout(timer);
    if (!gone) child.kill('SIGKILL');
  }

  /** Synchronous cleanup for process exit; a process still loading is killed too, which fails its load (#62). */
  kill() {
    this.killed = true;
    this.child?.kill('SIGKILL');
  }

  #took({ device, fallback, supportsPrompt }: ChildState) {
    Object.assign(this, { device: device ?? null, fallback: fallback ?? null, supportsPrompt: Boolean(supportsPrompt) });
  }

  #ask(request: ChildRequest): Promise<ChildAnswer & { ok: true }> {
    const child = this.child;
    if (!child?.connected) return Promise.reject(new Error(`${this.name} is not loaded`));
    const id = ++this.#next;
    return new Promise((resolve, reject) => {
      this.#waiting.set(id, { resolve, reject });
      child.send({ ...request, id });
    });
  }

  #answer(answer: ChildAnswer) {
    const waiting = this.#waiting.get(answer.id);
    if (!waiting) return;
    this.#waiting.delete(answer.id);
    if (answer.ok) waiting.resolve(answer);
    else waiting.reject(Object.assign(new Error(answer.error.message), answer.error.name ? { name: answer.error.name } : {}));
  }

  /** The process ended or could not start: a crash once loaded is reported first, then what waited for it fails. */
  #ended(child: ChildProcess, message: string) {
    const ours = this.child === child;
    if (ours) this.child = null;
    if (ours && this.#ready) {
      this.#ready = false;
      this.onCrash?.(message);
    }
    if (!ours && this.child) return; // an earlier process of this engine; the requests are the current one's
    for (const waiting of this.#waiting.values()) waiting.reject(new Error(message));
    this.#waiting.clear();
  }
}
