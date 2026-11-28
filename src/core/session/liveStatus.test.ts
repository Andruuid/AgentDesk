import { describe, expect, it, vi } from 'vitest';
import { LiveStatusRelay, NO_LIVE_STATUS, type LiveStatus, type LiveStatusSource } from './liveStatus';

function fakeSource(): LiveStatusSource & { set(id: string, s: LiveStatus | undefined): void } {
  const status = new Map<string, LiveStatus>();
  const listeners = new Set<() => void>();
  return {
    statusOf: (id) => status.get(id),
    onDidChange: (l) => {
      listeners.add(l);
      return { dispose: () => listeners.delete(l) };
    },
    set(id, s) {
      if (s) status.set(id, s);
      else status.delete(id);
      for (const l of listeners) l();
    },
  };
}

describe('LiveStatusRelay', () => {
  it('is idle for everything until a source is provided', () => {
    const relay = new LiveStatusRelay();
    expect(relay.statusOf('s1')).toBeUndefined();
    expect(NO_LIVE_STATUS.statusOf('s1')).toBeUndefined();
  });

  it('forwards status and change events of the provided source, and fires on swap', () => {
    const relay = new LiveStatusRelay();
    const onChange = vi.fn();
    relay.onDidChange(onChange);
    const source = fakeSource();
    const provided = relay.provide(source);
    expect(onChange).toHaveBeenCalledTimes(1);
    source.set('s1', 'running');
    expect(relay.statusOf('s1')).toBe('running');
    expect(onChange).toHaveBeenCalledTimes(2);
    provided.dispose();
    expect(relay.statusOf('s1')).toBeUndefined();
    expect(onChange).toHaveBeenCalledTimes(3);
    source.set('s1', 'needs-input');
    expect(onChange).toHaveBeenCalledTimes(3); // the old source is no longer heard
  });
});
