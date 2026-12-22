/**
 * The process a ChildEngine starts (#102): it loads one engine of this folder (or a test's stand-in), transcribes with
 * it as the server asks over IPC, and says where the model runs. It ends when the server unloads the model, or when the
 * server goes away (the IPC channel closes), so a model is never left running on its own.
 */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Engine, TranscribeOptions, TranscribeResult } from '../../types/engine.ts';

/** Which engine the process runs: a module (relative to this folder, or absolute), its exported class, its options. */
export type ChildEngineSpec = { module: string; exported: string; options: Record<string, unknown> };
/** Where the model runs, and whether it takes a prompt: told after the load, and after every sentence. */
export type ChildState = { device?: string | null; fallback?: string | null; supportsPrompt?: boolean };
export type ChildRequest = ({ type: 'load' } & ChildEngineSpec) | { type: 'transcribe'; samples: Float32Array; opts: TranscribeOptions };
export type ChildAnswer = { id: number } & (({ ok: true; result?: TranscribeResult } & ChildState) | { ok: false; error: { message: string; name?: string } });

const HERE = path.dirname(fileURLToPath(import.meta.url));
let engine: Engine | null = null;

const state = (e: Engine): ChildState => ({ device: e.device ?? null, fallback: e.fallback ?? null, supportsPrompt: Boolean(e.supportsPrompt) });
const answer = (a: ChildAnswer) => process.send?.(a);

async function handle(request: ChildRequest): Promise<{ ok: true; result?: TranscribeResult } & ChildState> {
  if (request.type === 'load') {
    if (engine) throw new Error('a model is loaded already');
    const mod = await import(pathToFileURL(path.resolve(HERE, request.module)).href);
    const Class = mod[request.exported] as new (options: Record<string, unknown>) => Engine;
    if (typeof Class !== 'function') throw new Error(`${request.module} has no ${request.exported}`);
    const loading = new Class(request.options);
    await loading.load();
    engine = loading;
    return { ok: true, ...state(engine) };
  }
  if (!engine) throw new Error('no model is loaded');
  const result = await engine.transcribe(request.samples, request.opts);
  return { ok: true, result, ...state(engine) };
}

process.on('message', (request: ChildRequest & { id: number }) => {
  handle(request).then(
    (ok) => answer({ id: request.id, ...ok }),
    (err: any) => answer({ id: request.id, ok: false, error: { message: String(err?.message ?? err), name: err?.name } }),
  );
});
// The server unloaded the model (SIGTERM, the default: the process ends at once) or went away.
process.on('disconnect', () => process.exit(0));
