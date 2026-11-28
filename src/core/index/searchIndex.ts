// Main-thread client of the search index (S-31). No vscode import.
//
// Owns the index worker (`dist/indexWorker.js`, see indexWorker.ts) and the
// cross-window writer role (rule 4 of "Several windows, one vault"):
// - `<globalStorage>/runtime/index.lock` is a SharedLock (S-03; heartbeat
//   10 s, stale 30 s). The window that holds it is the writer: its worker
//   opens the DB read-write and builds/updates it. Every other window's
//   worker opens it read-only and only queries.
// - A reader tries to take the lock every `pollMs` (5 s). The lock is
//   removed synchronously when its window shuts down, so a reader normally
//   takes over within 5 s; after a crash the lock goes stale 30 s after its
//   last heartbeat, i.e. at most ~30 s after the crash (+ one poll).
// - A writer whose lease was lost (it hung > 30 s and another window took
//   over) becomes a reader.
//
// Updates: a full pass (`syncAll`: every session file from the catalog,
// archived included; unchanged mtime/size skipped) when this window becomes
// the writer and when the catalog is rebuilt; `sessionsChanged` for catalog
// deltas. S-32 replaces this with a manifest-based incremental updater.

import { readFileSync, rmSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { LockTimeoutError, parseLockInfo, SharedLock, type LockLease } from '../vault/sharedLock';
import type { SearchHit } from './ftsStore';
import type { SessionRef } from './indexDocuments';
import type { FromWorker, ToWorker, WorkerInit } from './indexProtocol';

export interface SearchIndexLog {
  info(message: string): void;
  warn(message: string): void;
  error(message: string, err?: unknown): void;
}

export interface SearchIndexOptions {
  /** Absolute path of the bundled worker (`dist/indexWorker.js`). */
  readonly workerFile: string;
  /** `<globalStorage>/index/search-v1.sqlite`. */
  readonly dbFile: string;
  /** `<globalStorage>/runtime/index.lock`. */
  readonly lockFile: string;
  /** Every session file to index (catalog `allSessions()`, archived included). */
  readonly listSessions: () => readonly SessionRef[];
  readonly log: SearchIndexLog;
  /** How often a reader tries to take the lock. Default 5 000 ms. */
  readonly pollMs?: number;
}

export interface IndexProgress {
  readonly done: number;
  readonly total: number;
}

export interface SearchResult {
  readonly hits: readonly SearchHit[];
  /** No index to read yet (another window is still building the first one). */
  readonly notReady: boolean;
}

interface Disposable {
  dispose(): void;
}

export class SearchIndex {
  private worker: Worker | undefined;
  private lease: LockLease | undefined;
  private readonly lock: SharedLock;
  private poll: ReturnType<typeof setInterval> | undefined;
  private nextId = 1;
  private readonly calls = new Map<number, (r: SearchResult) => void>();
  private readonly progressListeners = new Set<(p: IndexProgress | undefined) => void>();
  private current: IndexProgress | undefined;
  private disposed = false;
  private taking = false;

  constructor(private readonly options: SearchIndexOptions) {
    // timeoutMs 0: `acquire` either takes the lock now (free or stale) or throws.
    this.lock = new SharedLock(options.lockFile, { timeoutMs: 0 });
  }

  /** True while this window holds index.lock and its worker writes the index. */
  get isWriter(): boolean {
    return this.lease !== undefined;
  }

  /** Progress of the running build pass; undefined when idle. */
  get progress(): IndexProgress | undefined {
    return this.current;
  }

  onDidChangeProgress(listener: (p: IndexProgress | undefined) => void): Disposable {
    this.progressListeners.add(listener);
    return { dispose: () => this.progressListeners.delete(listener) };
  }

  /** Spawns the worker and tries to become the writer. */
  start(): void {
    if (this.worker || this.disposed) return;
    const worker = new Worker(this.options.workerFile, {
      workerData: { dbFile: this.options.dbFile } satisfies WorkerInit,
    });
    this.worker = worker;
    worker.on('message', (m: FromWorker) => this.onMessage(m));
    worker.on('error', (err) => this.options.log.error('Search index worker failed', err));
    worker.on('exit', (code) => {
      if (this.worker !== worker) return;
      this.worker = undefined;
      for (const resolve of this.calls.values()) resolve({ hits: [], notReady: true });
      this.calls.clear();
      this.setProgress(undefined);
      if (!this.disposed) this.options.log.warn(`Search index worker exited (code ${code}); search is unavailable.`);
    });
    this.send({ type: 'role', writer: false });
    void this.tryTakeLock();
    const pollMs = this.options.pollMs ?? 5_000;
    this.poll = setInterval(() => void this.tick(), pollMs);
    this.poll.unref?.();
  }

  /** Queries the index (works in reader and writer windows). */
  search(query: string, limit = 50): Promise<SearchResult> {
    if (!this.worker) return Promise.resolve({ hits: [], notReady: true });
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.calls.set(id, resolve);
      this.send({ type: 'search', id, query, limit });
    });
  }

  /** Full pass over every session file (writer only; readers ignore it). */
  syncAll(): void {
    if (this.isWriter) this.send({ type: 'sync', full: this.options.listSessions() });
  }

  /** Incremental update from a catalog delta (writer only). `removed`: paths or pathKeys. */
  sessionsChanged(changed: readonly SessionRef[], removed: readonly string[]): void {
    if (!this.isWriter || (!changed.length && !removed.length)) return;
    this.send({ type: 'sync', changed, removed });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.poll) clearInterval(this.poll);
    const lease = this.lease;
    this.lease = undefined;
    if (lease) {
      // Synchronous best effort, because the window is going away: another
      // window can take over at its next poll instead of after 30 s.
      try {
        const info = parseLockInfo(readFileSync(this.options.lockFile, 'utf8'));
        if (info?.pid === process.pid) rmSync(this.options.lockFile, { force: true });
      } catch {
        // gone already
      }
      void lease.release().catch(() => undefined);
    }
    const worker = this.worker;
    this.worker = undefined;
    if (worker) {
      this.send({ type: 'close' }, worker);
      void worker.terminate().catch(() => undefined);
    }
    for (const resolve of this.calls.values()) resolve({ hits: [], notReady: true });
    this.calls.clear();
    this.progressListeners.clear();
  }

  private async tick(): Promise<void> {
    if (this.disposed) return;
    if (this.lease?.lost) {
      this.options.log.warn('Search index: another window took over index.lock; this window now reads only.');
      this.lease = undefined;
      this.send({ type: 'role', writer: false });
      this.setProgress(undefined);
      return;
    }
    if (!this.lease) await this.tryTakeLock();
  }

  private async tryTakeLock(): Promise<void> {
    if (this.taking || this.lease || this.disposed) return;
    this.taking = true;
    try {
      const lease = await this.lock.acquire();
      if (this.disposed) {
        await lease.release();
        return;
      }
      this.lease = lease;
      this.options.log.info('Search index: this window holds index.lock and writes the index.');
      this.send({ type: 'role', writer: true });
      this.syncAll();
    } catch (err) {
      if (!(err instanceof LockTimeoutError)) this.options.log.error('Search index: cannot take index.lock', err);
    } finally {
      this.taking = false;
    }
  }

  private onMessage(m: FromWorker): void {
    switch (m.type) {
      case 'progress':
        this.setProgress(m.total > 0 && m.done < m.total ? { done: m.done, total: m.total } : undefined);
        return;
      case 'result': {
        const resolve = this.calls.get(m.id);
        this.calls.delete(m.id);
        if (m.error) this.options.log.warn(`Search failed: ${m.error}`);
        resolve?.({ hits: m.hits, notReady: m.notReady === true });
        return;
      }
      case 'log':
        if (m.level === 'error') this.options.log.error(m.message);
        else this.options.log[m.level](m.message);
        return;
    }
  }

  private setProgress(p: IndexProgress | undefined): void {
    if (p === undefined && this.current === undefined) return;
    this.current = p;
    for (const l of this.progressListeners) l(p);
  }

  private send(m: ToWorker, worker = this.worker): void {
    worker?.postMessage(m);
  }
}
