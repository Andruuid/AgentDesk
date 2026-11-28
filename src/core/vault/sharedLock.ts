// Cross-window file lock. No vscode import.
//
// Rule 3 of "Several windows, one vault" (docs/golive-open.md): every window
// takes `<globalStorage>/runtime/vault.lock` before a read-modify-write of
// shared vault files (agentdesk.json, folder moves, auto-archive). S-31 reuses
// this class for `index.lock`.
//
// - Acquire = exclusive create (`wx`) of the lock file holding pid, token and
//   heartbeat. If it exists, poll until it is released or `timeoutMs` passes.
// - While held, the heartbeat is refreshed every `heartbeatMs` (10 s).
// - A lock whose heartbeat is older than `staleMs` (30 s) belongs to a dead or
//   hung window and is taken over. A takeover re-reads the file and deletes it
//   only if it is still the same stale lock; the remaining race (two windows
//   taking over the same stale lock in the same millisecond) is accepted.
// - Within one window, callers of `withLock` queue in-process first, so a
//   window never waits on its own lock file.
// - Windows: while the holder deletes the file (release), other handles see
//   it "delete pending" for a moment, and opening it fails with EPERM/EACCES
//   instead of EEXIST/ENOENT. That is a busy lock, not an error: acquire
//   polls again (until `timeoutMs`, then the error is thrown).

import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { atomicWrite } from './atomicWrite';

export interface LockInfo {
  readonly pid: number;
  /** Unique per acquisition; tells our lock apart from a later one. */
  readonly token: string;
  /** `now()` of the last heartbeat, ms since epoch. */
  readonly heartbeat: number;
}

export interface TimerApi {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface SharedLockOptions {
  /** A lock whose heartbeat is older than this is taken over. Default 30 000. */
  readonly staleMs?: number;
  /** Heartbeat interval while held. Default 10 000. */
  readonly heartbeatMs?: number;
  /** How long acquire waits for another holder. Default 30 000. */
  readonly timeoutMs?: number;
  /** Poll interval while waiting. Default 100. */
  readonly pollMs?: number;
  readonly pid?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly timer?: TimerApi;
}

export class LockTimeoutError extends Error {
  constructor(
    readonly file: string,
    readonly holder: LockInfo | undefined,
  ) {
    super(
      `Timed out waiting for ${file}` +
        (holder ? ` (held by process ${holder.pid}, heartbeat ${new Date(holder.heartbeat).toISOString()})` : ''),
    );
    this.name = 'LockTimeoutError';
  }
}

export interface LockLease {
  /** True if another window took the lock over (our heartbeat stalled for > staleMs). */
  readonly lost: boolean;
  release(): Promise<void>;
}

const defaultTimer: TimerApi = {
  set: (fn, ms) => {
    const t = setInterval(fn, ms);
    t.unref?.();
    return t;
  },
  clear: (h) => clearInterval(h as ReturnType<typeof setInterval>),
};

export class SharedLock {
  private readonly staleMs: number;
  private readonly heartbeatMs: number;
  private readonly timeoutMs: number;
  private readonly pollMs: number;
  private readonly pid: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timer: TimerApi;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    readonly file: string,
    options: SharedLockOptions = {},
  ) {
    this.staleMs = options.staleMs ?? 30_000;
    this.heartbeatMs = options.heartbeatMs ?? 10_000;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.pollMs = options.pollMs ?? 100;
    this.pid = options.pid ?? process.pid;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.timer = options.timer ?? defaultTimer;
  }

  /** Runs `fn` while holding the lock; queues behind other callers in this window. */
  withLock<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.tail.then(async () => {
      const lease = await this.acquire();
      try {
        return await fn();
      } finally {
        await lease.release();
      }
    });
    this.tail = run.catch(() => undefined);
    return run;
  }

  /** Takes the lock file. Prefer `withLock`; a direct caller must release the lease. */
  async acquire(): Promise<LockLease> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const deadline = this.now() + this.timeoutMs;
    for (;;) {
      const info: LockInfo = { pid: this.pid, token: randomBytes(8).toString('hex'), heartbeat: this.now() };
      let held: Awaited<ReturnType<SharedLock['readHolder']>>;
      try {
        if (await this.tryCreate(info)) return this.lease(info);
        held = await this.readHolder();
      } catch (err) {
        if (!isDeletePending(err) || this.now() >= deadline) throw err;
        await this.sleep(this.pollMs);
        continue;
      }
      if (held === undefined) continue; // released in between
      if (this.now() - held.heartbeat > this.staleMs) {
        await this.takeOver(held);
        continue;
      }
      if (this.now() >= deadline) throw new LockTimeoutError(this.file, held.info);
      await this.sleep(this.pollMs);
    }
  }

  private async tryCreate(info: LockInfo): Promise<boolean> {
    try {
      await fs.writeFile(this.file, JSON.stringify(info), { flag: 'wx' });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw err;
    }
  }

  /**
   * Current holder. `info` is undefined while the file is unreadable (e.g. just
   * created and still empty); its age then comes from the file's mtime.
   */
  private async readHolder(): Promise<{ info: LockInfo | undefined; heartbeat: number; raw: string } | undefined> {
    let raw: string;
    let mtime: number;
    try {
      [raw, mtime] = await Promise.all([fs.readFile(this.file, 'utf8'), fs.stat(this.file).then((s) => s.mtimeMs)]);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
    const info = parseLockInfo(raw);
    return { info, heartbeat: info?.heartbeat ?? mtime, raw };
  }

  private async takeOver(stale: { raw: string }): Promise<void> {
    const again = await this.readHolder();
    if (again?.raw !== stale.raw) return; // changed meanwhile: re-evaluate
    await fs.rm(this.file, { force: true });
  }

  private lease(info: LockInfo): LockLease {
    let current = info;
    let lost = false;
    let released = false;
    const isOurs = async (): Promise<boolean> => (await this.readHolder())?.info?.token === info.token;

    const beat = async (): Promise<void> => {
      if (released || lost) return;
      if (!(await isOurs())) {
        lost = true;
        this.timer.clear(handle);
        return;
      }
      current = { ...current, heartbeat: this.now() };
      await atomicWrite(this.file, JSON.stringify(current));
    };
    const handle = this.timer.set(() => void beat().catch(() => undefined), this.heartbeatMs);

    return {
      get lost() {
        return lost;
      },
      release: async () => {
        if (released) return;
        released = true;
        this.timer.clear(handle);
        if (await isOurs().catch(() => false)) await fs.rm(this.file, { force: true });
      },
    };
  }
}

/** EPERM/EACCES: on Windows, a file another handle is deleting (or a real permission problem; acquire gives up at its deadline). */
function isDeletePending(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EPERM' || code === 'EACCES';
}

export function parseLockInfo(raw: string): LockInfo | undefined {
  try {
    const v = JSON.parse(raw) as Partial<LockInfo> | null;
    if (v && typeof v.pid === 'number' && typeof v.token === 'string' && typeof v.heartbeat === 'number') {
      return { pid: v.pid, token: v.token, heartbeat: v.heartbeat };
    }
  } catch {
    // empty or partial file
  }
  return undefined;
}
