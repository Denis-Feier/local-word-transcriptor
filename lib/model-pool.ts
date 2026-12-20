// The models in use when each mic can have its own (per-mic profiles): the room's model, which the model menu picks
// and every mic without a model of its own uses, and one more copy of a model for each other model a mic's profile
// names. Mics that name the same model share its one copy; a model no mic names any more finishes the sentences it
// has and is then unloaded. With 'shared' settings only the room's model is loaded, as before.
import { EventEmitter } from 'node:events';
import os from 'node:os';
import type { Transcriber } from './transcriber.ts';
import type { Model } from '../types/model.ts';
import type { TranscriberStatus } from '../types/engine.ts';

/** About how much memory a model takes, in MB: its size on disk ('1.1 GB', '740 MB'); 0 for the cloud and macOS's own. */
export function sizeMb(model: Pick<Model, 'size' | 'cloud'> | null | undefined): number {
  if (!model || model.cloud) return 0;
  const m = /([\d.]+)\s*(GB|MB)/i.exec(model.size);
  if (!m) return 0;
  return Math.round(Number(m[1]) * (m[2].toUpperCase() === 'GB' ? 1024 : 1));
}

/** Share of this computer's memory the loaded models may take before the page warns that they may not fit. */
export const MEMORY_SHARE = 0.5;

/**
 * Events: 'state' when one of the extra models changes state, or one is unloaded (the room's model emits its own).
 */
export class ModelPool extends EventEmitter {
  room: Transcriber;
  #make: () => Transcriber;
  /** model id -> the transcriber of a model a mic uses that is not the room's. */
  #extra = new Map<string, Transcriber>();
  /** model id -> a model no mic uses any more, finishing its sentences before it is unloaded. */
  #retiring = new Map<string, Transcriber>();

  /** make: a new Transcriber, with no model yet (a test makes one with a stand-in engine). */
  constructor(room: Transcriber, make: () => Transcriber) {
    super();
    this.room = room;
    this.#make = make;
  }

  /** The transcriber for a mic whose model is `id`: null, the room's model, or one use() has not loaded means the room's. */
  for(id: string | null): Transcriber {
    if (id === null || id === this.room.model?.id) return this.room;
    return this.#extra.get(id) ?? this.room;
  }

  /**
   * The models the mics use now (null: the room's). Loads the ones not loaded yet, and lets go of the ones no mic
   * uses: each finishes its sentences first. A model let go of and wanted again before it is unloaded is kept.
   */
  use(ids: Iterable<string | null>) {
    const room = this.room.model?.id;
    const want = new Set([...ids].filter((id): id is string => id !== null && id !== room));
    for (const [id, tr] of this.#extra) {
      if (!want.has(id)) this.#retire(id, tr).catch((err) => console.error(`\n! Could not unload ${tr.model?.label ?? id}: ${err.message}`));
    }
    for (const id of want) {
      if (this.#extra.has(id)) continue;
      const back = this.#retiring.get(id);
      if (back) {
        this.#retiring.delete(id);
        this.#extra.set(id, back);
        continue;
      }
      const tr = this.#make();
      tr.on('state', () => this.emit('state'));
      this.#extra.set(id, tr);
      tr.select(id);
    }
  }

  /** How the model of a mic whose model is `id` is: a model that could not even start (not downloaded) still names it. */
  status(id: string | null): TranscriberStatus {
    const tr = this.for(id);
    const status = tr.status();
    return tr === this.room || status.model ? status : { ...status, model: id };
  }

  /** A model was downloaded: a mic's model that could not start without it starts now. */
  retry(id: string) {
    const tr = this.#extra.get(id);
    if (tr && tr.state === 'error') tr.select(id);
  }

  /** The models in use, the room's first: one transcriber each. */
  get inUse(): Transcriber[] {
    return [this.room, ...this.#extra.values()];
  }

  /** Every transcriber, the ones being let go of too: what a shutdown waits for and stops. */
  get all(): Transcriber[] {
    return [...this.inUse, ...this.#retiring.values()];
  }

  get busy() {
    return this.all.some((tr) => tr.busy);
  }

  /** A model being loaded right now, if any (the room's first). */
  get loading(): Transcriber | null {
    return this.all.find((tr) => tr.loading) ?? null;
  }

  /** The ids of the models loaded or loading, one each, the room's first. */
  loaded(): string[] {
    return [...new Set(this.inUse.map((tr) => tr.model?.id).filter((id): id is string => Boolean(id)))];
  }

  /**
   * How much memory the models in use take, and a warning when more than one is loaded: that they may not fit in
   * memory (more than MEMORY_SHARE of it), or else that they share the computer and each is slower.
   */
  memory(totalMb = Math.round(os.totalmem() / 2 ** 20)): { needMb: number; totalMb: number; warning: string | null } {
    const models = [...new Map(this.inUse.filter((tr) => tr.model).map((tr) => [(tr.model as Model).id, tr.model as Model])).values()];
    const needMb = models.reduce((sum, m) => sum + sizeMb(m), 0);
    const local = models.filter((m) => !m.cloud).length;
    let warning: string | null = null;
    const gb = (mb: number) => `${(mb / 1024).toFixed(1)} GB`;
    if (models.length > 1 && needMb > MEMORY_SHARE * totalMb) {
      warning = `These ${models.length} models need about ${gb(needMb)}, and this computer has ${gb(totalMb)} of memory: they may not fit. Use the same model on more mics.`;
    } else if (local > 1) {
      warning = `${local} models run at the same time and share this computer, so each one is slower. If the text falls behind, use the same model on more mics.`;
    }
    return { needMb, totalMb, warning };
  }

  async drain(timeoutMs: number) {
    await Promise.all(this.all.map((tr) => tr.drain(timeoutMs)));
  }

  /** Synchronous cleanup for process exit (Transcriber.kill), of every model. */
  kill() {
    for (const tr of this.all) tr.kill();
  }

  /** Wait (at most ms) for every model being loaded; true when none is loading any more. */
  async loadEnded(ms: number): Promise<boolean> {
    return (await Promise.all(this.all.map((tr) => tr.loadEnded(ms)))).every(Boolean);
  }

  /** No mic uses this model any more: once it has finished its sentences (and its load), unload it for good. */
  async #retire(id: string, tr: Transcriber) {
    this.#extra.delete(id);
    this.#retiring.set(id, tr);
    this.emit('state');
    // A sentence sent once more after its model went away (Transcriber #transcribe) joins the queue late: wait again.
    while (this.#retiring.get(id) === tr) {
      await Promise.all([tr.queue, ...tr.sentences, ...tr.commits]);
      await new Promise((resolve) => setImmediate(resolve));
      if (!tr.busy) break;
    }
    if (this.#retiring.get(id) !== tr) return; // wanted again meanwhile
    this.#retiring.delete(id);
    tr.closed = true; // nothing loads or restarts it any more
    await tr.shutdown();
    this.emit('state');
  }
}
