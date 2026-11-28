import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StreamEvent } from '../../shared/protocol/chat';
import { StreamBatcher } from './streamBatcher';

const delta = (text: string, messageId = 'm1'): StreamEvent => ({ type: 'textDelta', messageId, text });

describe('StreamBatcher', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('delivers 200 deltas/s in batches at most every 50 ms, losing nothing', () => {
    const posts: { at: number; events: StreamEvent[] }[] = [];
    const batcher = new StreamBatcher((events) => posts.push({ at: Date.now(), events }));

    let sent = '';
    for (let i = 0; i < 200; i++) {
      const text = `${i} `;
      sent += text;
      batcher.push(delta(text));
      vi.advanceTimersByTime(5);
    }
    vi.advanceTimersByTime(50);

    const gaps = posts.slice(1).map((p, i) => p.at - posts[i]!.at);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(50);
    expect(posts.length).toBeLessThanOrEqual(21);
    expect(posts.length).toBeGreaterThanOrEqual(19);
    // Adjacent deltas of one message are merged: one event per batch.
    expect(posts.every((p) => p.events.length === 1)).toBe(true);
    expect(posts.map((p) => (p.events[0] as { text: string }).text).join('')).toBe(sent);
  });

  it('posts the first delta at once, then waits out the interval', () => {
    const post = vi.fn();
    const batcher = new StreamBatcher(post);
    batcher.push(delta('a'));
    expect(post).toHaveBeenCalledTimes(1);
    batcher.push(delta('b'));
    batcher.push(delta('c'));
    vi.advanceTimersByTime(49);
    expect(post).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(post).toHaveBeenLastCalledWith([delta('bc')]);
  });

  it('flushes pending deltas in order when a non-delta event arrives', () => {
    const post = vi.fn();
    const batcher = new StreamBatcher(post);
    batcher.push(delta('a'));
    batcher.push(delta('b'));
    batcher.push(delta('x', 'm2'));
    batcher.push({ type: 'done', reason: 'completed' });
    expect(post).toHaveBeenLastCalledWith([delta('b'), delta('x', 'm2'), { type: 'done', reason: 'completed' }]);
    vi.advanceTimersByTime(100);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('posts nothing after dispose', () => {
    const post = vi.fn();
    const batcher = new StreamBatcher(post);
    batcher.push(delta('a'));
    batcher.push(delta('b'));
    batcher.dispose();
    vi.advanceTimersByTime(100);
    batcher.push(delta('c'));
    expect(post).toHaveBeenCalledTimes(1);
  });
});
