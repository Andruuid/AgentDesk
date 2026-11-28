// Messages between the main thread (searchIndex.ts) and the index worker
// (indexWorker.ts), S-31. Plain structured-clone data. No vscode import.

import type { SearchHit } from './ftsStore';
import type { SessionRef } from './indexDocuments';

export interface WorkerInit {
  readonly dbFile: string;
}

export type ToWorker =
  /** Writer opens the DB read-write (and builds it); reader opens it read-only. */
  | { readonly type: 'role'; readonly writer: boolean }
  /**
   * Writer only. `full`: the complete list of session files; files not in it
   * are dropped, the others re-read when their mtime/size changed.
   * `changed` / `removed` (pathKeys or paths): an incremental update.
   */
  | {
      readonly type: 'sync';
      readonly full?: readonly SessionRef[];
      readonly changed?: readonly SessionRef[];
      readonly removed?: readonly string[];
    }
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
      readonly error?: string;
    }
  | { readonly type: 'log'; readonly level: 'info' | 'warn' | 'error'; readonly message: string };
