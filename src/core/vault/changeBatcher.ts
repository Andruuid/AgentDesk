// Coalesces raw file-watcher events into batches (S-04). No vscode import.
//
// A batch is flushed `delayMs` after the last event (trailing debounce), but
// never later than `maxWaitMs` after its first event, so a stream of saves
// still reaches the catalog within ~0.5 s. 20 saves of one file within 1 s
// therefore produce at most two flushes, each listing that file once.

export type FileChangeKind = 'created' | 'changed' | 'deleted';

export interface FileChange {
  /** Absolute file-system path. */
  readonly path: string;
  readonly kind: FileChangeKind;
}

/** Timer functions; injectable for tests. */
export interface BatcherTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
}

export interface ChangeBatcherOptions {
  readonly delayMs?: number;
  readonly maxWaitMs?: number;
  /** Paths for which this returns true are dropped (e.g. `isAtomicTempFile`). */
  readonly ignore?: (path: string) => boolean;
  readonly timers?: BatcherTimers;
}

export const DEFAULT_DELAY_MS = 200;
export const DEFAULT_MAX_WAIT_MS = 500;

const globalTimers: BatcherTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
};

export class ChangeBatcher {
  private pending = new Map<string, FileChangeKind>();
  private timer: unknown;
  private firstAt = 0;
  private disposed = false;
  private readonly delayMs: number;
  private readonly maxWaitMs: number;
  private readonly ignore: (path: string) => boolean;
  private readonly timers: BatcherTimers;

  constructor(
    private readonly onFlush: (changes: FileChange[]) => void,
    options: ChangeBatcherOptions = {},
  ) {
    this.delayMs = options.delayMs ?? DEFAULT_DELAY_MS;
    this.maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    this.ignore = options.ignore ?? (() => false);
    this.timers = options.timers ?? globalTimers;
  }

  push(path: string, kind: FileChangeKind): void {
    if (this.disposed || this.ignore(path)) return;
    const now = this.timers.now();
    if (this.pending.size === 0) this.firstAt = now;
    this.pending.set(path, mergeKinds(this.pending.get(path), kind));
    this.cancelTimer();
    const wait = Math.max(0, Math.min(this.delayMs, this.firstAt + this.maxWaitMs - now));
    this.timer = this.timers.setTimeout(() => this.flush(), wait);
  }

  /** Delivers the pending batch now (no-op when empty). */
  flush(): void {
    this.cancelTimer();
    if (this.pending.size === 0) return;
    const changes = [...this.pending].map(([path, kind]) => ({ path, kind }));
    this.pending = new Map();
    this.onFlush(changes);
  }

  /** Drops pending events; later pushes are ignored. */
  dispose(): void {
    this.disposed = true;
    this.cancelTimer();
    this.pending.clear();
  }

  private cancelTimer(): void {
    if (this.timer === undefined) return;
    this.timers.clearTimeout(this.timer);
    this.timer = undefined;
  }
}

/** Net effect of two events on one path inside a batch. */
export function mergeKinds(prev: FileChangeKind | undefined, next: FileChangeKind): FileChangeKind {
  if (prev === 'created' && next === 'changed') return 'created';
  if (prev === 'deleted' && next === 'created') return 'changed';
  return next;
}
