// Cross-window live status (S-21, "Several windows, one vault" rule 1). No
// vscode import.
//
// Each window writes one small file per session it owns that is live
// (`running` / `needs-input`) to `<globalStorage>/runtime/status/<id>.json`:
// status, workspace folder name, process id, heartbeat (epoch ms), work
// item and title. Files are rewritten on every change and every 10 s
// (heartbeat), and removed when the session goes idle / done / error or
// its panel closes, and on dispose. The folder is polled every 1.5 s (the
// plan's fallback to a watcher: cheap for a handful of tiny files, and
// reliable across windows); entries of other processes go to
// `StatusBus.setRemote`. An entry whose heartbeat is older than 30 s (its
// window died) is ignored and deleted.
//
// The folder is outside the vault, so no write-lock applies; writes are
// atomic (atomicWrite) and readers skip atomicWrite temp files.

import { promises as nodeFs } from 'node:fs';
import * as path from 'node:path';
import type { Disposable } from '../../providers/types';
import { atomicWrite, isAtomicTempFile } from '../vault/atomicWrite';
import type { LiveEntry, StatusBus } from './statusBus';
import { isLiveStatus } from './statusMachine';

export const HEARTBEAT_MS = 10_000;
// 1.5 s, under the 2 s the plan allows for a remote change to show.
export const POLL_MS = 1_500;
export const STALE_MS = 30_000;

/** Contents of one status file. */
export interface StatusFileData {
  sessionId: string;
  status: 'running' | 'needs-input';
  folder: string;
  pid: number;
  heartbeat: number;
  workItem?: string;
  title?: string;
}

export interface StatusFs {
  mkdir(dir: string): Promise<void>;
  /** File names in `dir`; empty when it does not exist. */
  list(dir: string): Promise<string[]>;
  /** Undefined when the file is gone. */
  read(file: string): Promise<string | undefined>;
  write(file: string, data: string): Promise<void>;
  /** Must not throw when the file is already gone. */
  remove(file: string): Promise<void>;
}

export const nodeStatusFs: StatusFs = {
  mkdir: async (dir) => void (await nodeFs.mkdir(dir, { recursive: true })),
  list: async (dir) => {
    try {
      return await nodeFs.readdir(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
  },
  read: async (file) => {
    try {
      return await nodeFs.readFile(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
  },
  write: (file, data) => atomicWrite(file, data),
  remove: (file) => nodeFs.rm(file, { force: true }),
};

export interface StatusClock {
  now(): number;
  every(ms: number, fn: () => void): Disposable;
}

export const systemClock: StatusClock = {
  now: () => Date.now(),
  every: (ms, fn) => {
    const t = setInterval(fn, ms);
    t.unref?.();
    return { dispose: () => clearInterval(t) };
  },
};

export interface StatusPublisherOptions {
  /** `<globalStorage>/runtime/status`. */
  dir: string;
  bus: StatusBus;
  fs?: StatusFs;
  clock?: StatusClock;
  onError?: (message: string, err: unknown) => void;
}

/** File name for a session id: anything outside `[A-Za-z0-9._-]` becomes `_`. */
export function statusFileName(sessionId: string): string {
  return `${sessionId.replace(/[^A-Za-z0-9._-]/g, '_')}.json`;
}

/** Parses a status file; undefined when it is not a valid entry. */
export function parseStatusFile(text: string): StatusFileData | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.sessionId !== 'string' || !r.sessionId) return undefined;
  if (typeof r.status !== 'string' || !isLiveStatus(r.status)) return undefined;
  if (typeof r.pid !== 'number' || typeof r.heartbeat !== 'number') return undefined;
  return {
    sessionId: r.sessionId,
    status: r.status,
    folder: typeof r.folder === 'string' ? r.folder : '',
    pid: r.pid,
    heartbeat: r.heartbeat,
    ...(typeof r.workItem === 'string' ? { workItem: r.workItem } : {}),
    ...(typeof r.title === 'string' ? { title: r.title } : {}),
  };
}

export class StatusPublisher implements Disposable {
  private readonly fs: StatusFs;
  private readonly clock: StatusClock;
  private readonly disposables: Disposable[] = [];
  /** Per-file write queue, so a write and the later remove never cross. */
  private readonly queues = new Map<string, Promise<void>>();
  /** Files this window wrote and has not removed yet. */
  private readonly written = new Set<string>();
  private polling: Promise<void> | undefined;
  private disposed = false;

  constructor(private readonly o: StatusPublisherOptions) {
    this.fs = o.fs ?? nodeStatusFs;
    this.clock = o.clock ?? systemClock;
  }

  /** Starts publishing local changes, the heartbeat and the poll. */
  start(): void {
    this.disposables.push(
      this.o.bus.onDidChangeLocal((c) => {
        if (c.status && isLiveStatus(c.status)) void this.writeEntry(c.sessionId);
        else if (c.previous && isLiveStatus(c.previous)) void this.removeEntry(c.sessionId);
      }),
      this.clock.every(HEARTBEAT_MS, () => void this.heartbeat()),
      this.clock.every(POLL_MS, () => void this.poll()),
    );
    void this.poll();
  }

  /** Rewrites every local live entry with a fresh heartbeat. */
  async heartbeat(): Promise<void> {
    await Promise.all(this.o.bus.localLive().map((e) => this.writeEntry(e.sessionId)));
  }

  /** Reads the folder once: remote entries to the bus, stale ones deleted. */
  poll(): Promise<void> {
    this.polling ??= this.readAll().finally(() => (this.polling = undefined));
    return this.polling;
  }

  private async readAll(): Promise<void> {
    if (this.disposed) return;
    const { dir, bus } = this.o;
    let names: string[];
    try {
      names = await this.fs.list(dir);
    } catch (err) {
      return this.error(`Reading live status folder ${dir} failed`, err);
    }
    const now = this.clock.now();
    const entries: Omit<LiveEntry, 'local'>[] = [];
    await Promise.all(
      names
        .filter((n) => n.endsWith('.json') && !isAtomicTempFile(n))
        .map(async (name) => {
          const file = path.join(dir, name);
          try {
            const text = await this.fs.read(file);
            if (text === undefined) return;
            const data = parseStatusFile(text);
            if (data && data.pid === bus.pid) return; // our own: the bus already knows it
            if (!data || now - data.heartbeat > STALE_MS) {
              // Stale (window died) or broken (files are written atomically, so
              // never half-written): ignored and removed. Another window may
              // remove it at the same time; remove tolerates that.
              await this.fs.remove(file);
              return;
            }
            entries.push(data);
          } catch (err) {
            this.error(`Reading live status file ${file} failed`, err);
          }
        }),
    );
    if (!this.disposed) bus.setRemote(entries);
  }

  private writeEntry(sessionId: string): Promise<void> {
    return this.enqueue(sessionId, async () => {
      const e = this.o.bus.entry(sessionId);
      if (!e?.local) return; // went idle meanwhile; the remove is queued after us
      const data: StatusFileData = {
        sessionId,
        status: e.status,
        folder: e.folder,
        pid: e.pid,
        heartbeat: this.clock.now(),
        ...(e.workItem ? { workItem: e.workItem } : {}),
        ...(e.title ? { title: e.title } : {}),
      };
      await this.fs.mkdir(this.o.dir);
      await this.fs.write(this.file(sessionId), `${JSON.stringify(data)}\n`);
      this.written.add(sessionId);
    });
  }

  private removeEntry(sessionId: string): Promise<void> {
    return this.enqueue(sessionId, async () => {
      if (this.o.bus.entry(sessionId)?.local) return; // live again
      await this.fs.remove(this.file(sessionId));
      this.written.delete(sessionId);
    });
  }

  private enqueue(sessionId: string, job: () => Promise<void>): Promise<void> {
    const prev = this.queues.get(sessionId) ?? Promise.resolve();
    const next = prev
      .then(() => (this.disposed ? undefined : job()))
      .catch((err: unknown) => this.error(`Writing live status of ${sessionId} failed`, err));
    this.queues.set(sessionId, next);
    void next.then(() => {
      if (this.queues.get(sessionId) === next) this.queues.delete(sessionId);
    });
    return next;
  }

  private file(sessionId: string): string {
    return path.join(this.o.dir, statusFileName(sessionId));
  }

  private error(message: string, err: unknown): void {
    this.o.onError?.(message, err);
  }

  /** Stops timers and removes this window's files. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const d of this.disposables.splice(0)) d.dispose();
    await Promise.all([...this.queues.values()]);
    await Promise.all(
      [...this.written].map((id) => this.fs.remove(this.file(id)).catch((err) => this.error('Cleanup failed', err))),
    );
    this.written.clear();
  }
}
