import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { StatusBus } from './statusBus';
import {
  parseStatusFile,
  STALE_MS,
  statusFileName,
  StatusPublisher,
  type StatusClock,
  type StatusFs,
} from './statusPublisher';

const DIR = path.join('g', 'runtime', 'status');

function memFs(): StatusFs & { files: Map<string, string> } {
  const files = new Map<string, string>();
  return {
    files,
    mkdir: async () => undefined,
    list: async (dir) => [...files.keys()].filter((f) => path.dirname(f) === dir).map((f) => path.basename(f)),
    read: async (f) => files.get(f),
    write: async (f, d) => void files.set(f, d),
    remove: async (f) => void files.delete(f),
  };
}

function fakeClock(): StatusClock & { t: number; tick(ms: number): void } {
  const timers: { ms: number; fn: () => void; next: number }[] = [];
  const c = {
    t: 1_000_000,
    now: () => c.t,
    every(ms: number, fn: () => void) {
      const timer = { ms, fn, next: c.t + ms };
      timers.push(timer);
      return { dispose: () => timers.splice(timers.indexOf(timer), 1) };
    },
    tick(ms: number) {
      const end = c.t + ms;
      for (;;) {
        const due = timers.filter((x) => x.next <= end).sort((a, b) => a.next - b.next)[0];
        if (!due) break;
        c.t = due.next;
        due.next += due.ms;
        due.fn();
      }
      c.t = end;
    },
  };
  return c;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function window(fs: StatusFs, clock: StatusClock, folder: string, pid: number) {
  const bus = new StatusBus(folder, pid);
  const pub = new StatusPublisher({ dir: DIR, bus, fs, clock });
  pub.start();
  return { bus, pub };
}

describe('StatusPublisher', () => {
  it('shares a needs-input session with another window and removes it when idle', async () => {
    const fs = memFs();
    const clock = fakeClock();
    const a = window(fs, clock, 'shop', 1);
    const b = window(fs, clock, 'docs', 2);
    a.bus.set('s1', 'needs-input', { workItem: 'shop/X', title: 'Fix' });
    await flush();
    const file = path.join(DIR, statusFileName('s1'));
    expect(parseStatusFile(fs.files.get(file)!)).toMatchObject({ status: 'needs-input', folder: 'shop', pid: 1 });
    await b.pub.poll();
    expect(b.bus.statusOf('s1')).toBe('needs-input');
    expect(b.bus.ownerOf('s1')).toEqual({ folder: 'shop', pid: 1, local: false });
    expect(b.bus.all()[0]).toMatchObject({ workItem: 'shop/X', title: 'Fix' });

    a.bus.set('s1', 'idle');
    await flush();
    expect(fs.files.has(file)).toBe(false);
    await b.pub.poll();
    expect(b.bus.statusOf('s1')).toBeUndefined();
  });

  it('keeps entries fresh with the heartbeat; a dead window disappears after 30 s', async () => {
    const fs = memFs();
    const clock = fakeClock();
    const a = window(fs, clock, 'shop', 1);
    const b = window(fs, clock, 'docs', 2);
    a.bus.set('s1', 'running');
    await flush();
    clock.tick(STALE_MS + 5_000); // heartbeats keep it alive
    await flush();
    await b.pub.poll();
    expect(b.bus.statusOf('s1')).toBe('running');

    await a.pub.dispose(); // window A "dies": simulate a crash by putting the file back
    expect(fs.files.size).toBe(0);
    const heartbeat = clock.t;
    fs.files.set(
      path.join(DIR, statusFileName('s1')),
      JSON.stringify({ sessionId: 's1', status: 'running', folder: 'shop', pid: 1, heartbeat }),
    );
    clock.t = heartbeat + STALE_MS - 1;
    await b.pub.poll();
    expect(b.bus.statusOf('s1')).toBe('running');
    clock.t = heartbeat + STALE_MS + 1;
    await b.pub.poll();
    expect(b.bus.statusOf('s1')).toBeUndefined();
    expect(fs.files.size).toBe(0);
  });

  it('ignores and removes broken files and skips temp files', async () => {
    const fs = memFs();
    const clock = fakeClock();
    const b = window(fs, clock, 'docs', 2);
    await flush(); // the first poll of start()
    fs.files.set(path.join(DIR, 'x.json'), '{nope');
    fs.files.set(path.join(DIR, '.y.json.agentdesk-tmp-abc'), '{}');
    await b.pub.poll();
    expect(b.bus.all()).toEqual([]);
    expect([...fs.files.keys()].map((f) => path.basename(f))).toEqual(['.y.json.agentdesk-tmp-abc']);
  });

  it('makes safe file names', () => {
    expect(statusFileName('a/b:c')).toBe('a_b_c.json');
  });
});
