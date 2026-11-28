import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LockTimeoutError, SharedLock, parseLockInfo, type TimerApi } from './sharedLock';

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-lock-'));
  file = path.join(dir, 'runtime', 'vault.lock');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

async function holder(): Promise<ReturnType<typeof parseLockInfo>> {
  return parseLockInfo(await fs.readFile(file, 'utf8'));
}

/** Timer that only fires when the test calls `tick()`. */
function manualTimer(): TimerApi & { tick(): Promise<void> } {
  const fns = new Map<number, () => void>();
  let next = 0;
  return {
    set: (fn) => {
      fns.set(++next, fn);
      return next;
    },
    clear: (h) => void fns.delete(h as number),
    tick: async () => {
      for (const fn of fns.values()) fn();
      await new Promise((r) => setTimeout(r, 30));
    },
  };
}

describe('SharedLock', () => {
  it('treats EPERM while the holder deletes the file (Windows "delete pending") as busy, not as an error', async () => {
    const eperm = (): never => {
      throw Object.assign(new Error('EPERM: operation not permitted, open'), { code: 'EPERM' });
    };
    const realWrite = fs.writeFile.bind(fs);
    const realRead = fs.readFile.bind(fs);
    let writes = 0;
    let reads = 0;
    vi.spyOn(fs, 'writeFile').mockImplementation(((...args: Parameters<typeof fs.writeFile>) =>
      ++writes === 1
        ? Promise.reject(Object.assign(new Error('EPERM'), { code: 'EPERM' }))
        : realWrite(...args)) as typeof fs.writeFile);
    const lock = new SharedLock(file, { pollMs: 1 });
    await fs.mkdir(path.dirname(file), { recursive: true });
    await realWrite(file, JSON.stringify({ pid: 1, token: 'other', heartbeat: Date.now() }));
    vi.spyOn(fs, 'readFile').mockImplementation(((...args: Parameters<typeof fs.readFile>) =>
      ++reads === 1 ? Promise.resolve().then(eperm) : realRead(...args)) as typeof fs.readFile);
    setTimeout(() => void fs.rm(file, { force: true }), 20);
    await expect(lock.withLock(() => 'done')).resolves.toBe('done');
    expect(writes).toBeGreaterThan(1);
  });

  it('gives up on a lasting EPERM at its deadline', async () => {
    vi.spyOn(fs, 'writeFile').mockRejectedValue(Object.assign(new Error('EPERM'), { code: 'EPERM' }));
    let t = 0;
    const lock = new SharedLock(file, { timeoutMs: 50, now: () => t, sleep: async () => void (t += 20) });
    await expect(lock.acquire()).rejects.toThrow(/EPERM/);
  });

  it('creates the lock file with pid and heartbeat and removes it on release', async () => {
    const lock = new SharedLock(file, { pid: 4242, now: () => 1000 });
    const seen = await lock.withLock(holder);
    expect(seen).toMatchObject({ pid: 4242, heartbeat: 1000 });
    await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('waits for another window to release, and releases even when fn throws', async () => {
    const a = new SharedLock(file, { pid: 1, pollMs: 5 });
    const b = new SharedLock(file, { pid: 2, pollMs: 5 });
    const leaseA = await a.acquire();
    const order: string[] = [];
    const waiting = b.withLock(async () => void order.push('b'));
    await new Promise((r) => setTimeout(r, 40));
    order.push('a-release');
    await leaseA.release();
    await waiting;
    expect(order).toEqual(['a-release', 'b']);

    await expect(
      b.withLock(() => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('queues callers within one window', async () => {
    const lock = new SharedLock(file, { pollMs: 5, timeoutMs: 200 });
    const order: number[] = [];
    await Promise.all(
      [1, 2, 3].map((n) =>
        lock.withLock(async () => {
          order.push(n);
          await new Promise((r) => setTimeout(r, 5));
        }),
      ),
    );
    expect(order).toEqual([1, 2, 3]);
  });

  it('takes over a lock whose heartbeat is older than 30 s', async () => {
    const now = 1_000_000;
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ pid: 9, token: 'dead', heartbeat: now - 30_001 }));
    const lock = new SharedLock(file, { pid: 3, now: () => now, timeoutMs: 0 });
    const seen = await lock.withLock(holder);
    expect(seen).toMatchObject({ pid: 3, heartbeat: now });
  });

  it('does not take over a live lock and times out naming the holder', async () => {
    let now = 1_000_000;
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ pid: 9, token: 'live', heartbeat: now - 29_000 }));
    const lock = new SharedLock(file, {
      now: () => now,
      sleep: async (ms) => void (now += ms),
      pollMs: 100,
      timeoutMs: 500,
    });
    const err = await lock.acquire().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LockTimeoutError);
    expect((err as LockTimeoutError).holder?.pid).toBe(9);
    expect((await holder())?.token).toBe('live');
  });

  it('refreshes the heartbeat while held and notices a takeover', async () => {
    let now = 5000;
    const timer = manualTimer();
    const lock = new SharedLock(file, { now: () => now, timer });
    const lease = await lock.acquire();
    now = 15_000;
    await timer.tick();
    expect((await holder())?.heartbeat).toBe(15_000);

    await fs.writeFile(file, JSON.stringify({ pid: 77, token: 'other', heartbeat: now }));
    await timer.tick();
    expect(lease.lost).toBe(true);
    await lease.release();
    expect((await holder())?.token).toBe('other'); // never deletes someone else's lock
  });
});
