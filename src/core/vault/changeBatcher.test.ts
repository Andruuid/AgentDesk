import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isAtomicTempFile } from './atomicWrite';
import { ChangeBatcher, mergeKinds, type FileChange } from './changeBatcher';

let flushes: FileChange[][];
let batcher: ChangeBatcher;

beforeEach(() => {
  vi.useFakeTimers();
  flushes = [];
  batcher = new ChangeBatcher((c) => flushes.push(c), { delayMs: 200, maxWaitMs: 500, ignore: isAtomicTempFile });
});

afterEach(() => {
  batcher.dispose();
  vi.useRealTimers();
});

describe('ChangeBatcher', () => {
  it('flushes once after the trailing delay', () => {
    batcher.push('/v/projects/a/project.md', 'changed');
    vi.advanceTimersByTime(199);
    expect(flushes).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(flushes).toEqual([[{ path: '/v/projects/a/project.md', kind: 'changed' }]]);
  });

  it('20 saves of one file within 1 s flush at most twice, each listing the file once', () => {
    for (let i = 0; i < 20; i++) {
      batcher.push('/v/projects/a/project.md', 'changed');
      vi.advanceTimersByTime(50);
    }
    vi.advanceTimersByTime(1000);
    expect(flushes.length).toBeGreaterThanOrEqual(1);
    expect(flushes.length).toBeLessThanOrEqual(2);
    for (const batch of flushes) expect(batch).toHaveLength(1);
  });

  it('never holds a batch longer than maxWait', () => {
    batcher.push('/v/a', 'changed');
    for (let t = 0; t < 4; t++) {
      vi.advanceTimersByTime(120);
      batcher.push('/v/a', 'changed');
    }
    // 480 ms elapsed; the max-wait deadline is 500 ms after the first event.
    vi.advanceTimersByTime(20);
    expect(flushes).toHaveLength(1);
  });

  it('ignores atomicWrite temp files', () => {
    batcher.push('/v/projects/a/.project.md.agentdesk-tmp-0a1b2c', 'created');
    batcher.push('/v/projects/a/.project.md.agentdesk-tmp-0a1b2c', 'deleted');
    vi.advanceTimersByTime(1000);
    expect(flushes).toHaveLength(0);
  });

  it('coalesces kinds per path', () => {
    expect(mergeKinds(undefined, 'changed')).toBe('changed');
    expect(mergeKinds('created', 'changed')).toBe('created');
    expect(mergeKinds('created', 'deleted')).toBe('deleted');
    expect(mergeKinds('deleted', 'created')).toBe('changed');
  });

  it('drops pending events on dispose', () => {
    batcher.push('/v/a', 'created');
    batcher.dispose();
    batcher.push('/v/b', 'created');
    vi.advanceTimersByTime(1000);
    expect(flushes).toHaveLength(0);
  });

  it('accepts injected timers', () => {
    let now = 0;
    const queued: { fn: () => void; at: number }[] = [];
    const out: FileChange[][] = [];
    const b = new ChangeBatcher((c) => out.push(c), {
      timers: {
        now: () => now,
        setTimeout: (fn, ms) => {
          const t = { fn, at: now + ms };
          queued.push(t);
          return t;
        },
        clearTimeout: (h) => queued.splice(queued.indexOf(h as (typeof queued)[number]), 1),
      },
    });
    b.push('/v/a', 'changed');
    now = 1000;
    for (const t of queued.splice(0)) if (t.at <= now) t.fn();
    expect(out).toEqual([[{ path: '/v/a', kind: 'changed' }]]);
  });
});
