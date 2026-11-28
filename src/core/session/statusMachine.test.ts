import { describe, expect, it } from 'vitest';
import { persistedStatus, StatusMachine, toSessionState } from './statusMachine';
import { StatusBus } from './statusBus';

const perm = (requestId: string) =>
  ({ type: 'permission', requestId, kind: 'edit', title: 'Edit', canAlwaysAllow: false }) as const;
const resolved = (requestId: string) =>
  ({ type: 'permissionResolved', requestId, decision: 'allow', by: 'user' }) as const;

describe('StatusMachine', () => {
  it('runs through a turn with a permission prompt', () => {
    const m = new StatusMachine();
    expect(m.status).toBe('idle');
    expect(m.apply({ type: 'turnStart', turnId: 't' })).toBe('running');
    expect(m.apply({ type: 'textDelta', messageId: 'm', text: 'x' })).toBeUndefined();
    expect(m.apply(perm('a'))).toBe('needs-input');
    expect(m.apply(perm('b'))).toBeUndefined();
    expect(m.apply(resolved('a'))).toBeUndefined();
    expect(m.apply(resolved('b'))).toBe('running');
    expect(m.apply({ type: 'done', reason: 'completed' })).toBe('idle');
  });

  it('goes to error and back to running on the next turn', () => {
    const m = new StatusMachine('idle');
    m.apply({ type: 'turnStart', turnId: 't' });
    expect(m.apply({ type: 'error', code: 'network', message: 'x', retryable: true })).toBe('error');
    expect(m.apply({ type: 'turnStart', turnId: 'u' })).toBe('running');
  });

  it('Mark as Done gives done', () => {
    const m = new StatusMachine('error');
    expect(m.status).toBe('error');
    expect(m.apply({ type: 'markDone' })).toBe('done');
  });

  it('reads a persisted transient state as idle', () => {
    expect(new StatusMachine('running').status).toBe('idle');
    expect(new StatusMachine('needs-input').status).toBe('idle');
    expect(persistedStatus('needs-input')).toBe('idle');
    expect(persistedStatus(undefined)).toBe('idle');
    expect(persistedStatus('done')).toBe('done');
    expect(persistedStatus('archived-later')).toBe('archived-later');
    expect(toSessionState('archived-later')).toBe('idle');
  });
});

describe('StatusBus', () => {
  it('merges local and remote live sessions; local wins', () => {
    const bus = new StatusBus('shop', 100);
    let fired = 0;
    bus.onDidChange(() => fired++);
    bus.set('a', 'running', { workItem: 'shop/X' });
    bus.setRemote([
      { sessionId: 'b', status: 'needs-input', folder: 'docs', pid: 200 },
      { sessionId: 'a', status: 'needs-input', folder: 'docs', pid: 200 },
      { sessionId: 'own', status: 'running', folder: 'shop', pid: 100 },
    ]);
    expect(bus.statusOf('a')).toBe('running');
    expect(bus.statusOf('b')).toBe('needs-input');
    expect(bus.statusOf('own')).toBeUndefined();
    expect(bus.ownerOf('b')).toEqual({ folder: 'docs', pid: 200, local: false });
    expect(
      bus
        .all()
        .map((e) => e.sessionId)
        .sort(),
    ).toEqual(['a', 'b']);
    expect(fired).toBe(2);
    bus.setRemote([
      { sessionId: 'b', status: 'needs-input', folder: 'docs', pid: 200 },
      { sessionId: 'a', status: 'needs-input', folder: 'docs', pid: 200 },
    ]);
    expect(fired).toBe(2); // unchanged
    bus.set('a', 'idle');
    expect(bus.statusOf('a')).toBeUndefined();
    expect(bus.ownerOf('a')?.local).toBe(true);
    bus.remove('a');
    expect(bus.statusOf('a')).toBe('needs-input');
  });

  it('reports local changes with the previous status and cause', () => {
    const bus = new StatusBus('w', 1);
    const seen: string[] = [];
    bus.onDidChangeLocal((c) => seen.push(`${c.previous}->${c.status}`));
    bus.set('s', 'idle');
    bus.set('s', 'running', {}, { type: 'turnStart', turnId: 't' });
    bus.set('s', 'running');
    bus.remove('s');
    expect(seen).toEqual(['undefined->idle', 'idle->running', 'running->undefined']);
  });
});
