// Messages between the main thread (searchIndex.ts) and the index worker
// (indexWorker.ts), S-31 / S-32. Plain structured-clone data. No vscode import.

import type { FileChange } from '../vault/changeBatcher';
import type { SearchHit } from './searchQuery';

export interface WorkerInit {
  readonly dbFile: string;
}

export type ToWorker =
  /** Writer opens the DB read-write (and builds it); reader opens it read-only. */
  | { readonly type: 'role'; readonly writer: boolean }
  /**
   * Writer only. `full`: scan the whole vault at `root` (unchanged files are
   * only stat'ed). `changes`: one watcher batch (incremental).
   */
  | {
      readonly type: 'sync';
      readonly root: string;
      readonly full?: boolean;
      readonly changes?: readonly FileChange[];
    }
  /** Writer only: drop everything and re-read the vault at `root`. */
  | { readonly type: 'rebuild'; readonly root: string }
  | { readonly type: 'search'; readonly id: number; readonly query: string; readonly limit: number }
  | { readonly type: 'close' };

export type FromWorker =
  /** Index build progress: `done` of `total` files re-read in the current pass. */
  | { readonly type: 'progress'; readonly done: number; readonly total: number }
  | {
      readonly type: 'result';
      readonly id: number;
      readonly hits: readonly SearchHit[];
      /** The DB is not built yet (reader before the writer's first build). */
      readonly notReady?: boolean;
      /** The first full build has not finished: results may be incomplete. */
      readonly partial?: boolean;
      readonly error?: string;
    }
  | { readonly type: 'log'; readonly level: 'info' | 'warn' | 'error'; readonly message: string };
