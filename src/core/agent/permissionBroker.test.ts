import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '../../providers/types';
import { PermissionBroker, type PermissionRequest } from './permissionBroker';
import { diffStat, unifiedDiff } from './unifiedDiff';

const edit: PermissionRequest = {
  kind: 'edit',
  tool: 'propose_edit',
  title: 'Edit a.ts',
  path: 'a.ts',
  diff: '-a\n+b',
};

function setup(): { broker: PermissionBroker; events: AgentEvent[] } {
  const events: AgentEvent[] = [];
  return { broker: new PermissionBroker({ emit: (e) => events.push(e), idPrefix: 's1' }), events };
}

describe('PermissionBroker', () => {
  it('emits a permission event and resolves with the answer', async () => {
    const { broker, events } = setup();
    const p = broker.request(edit);
    expect(events[0]).toMatchObject({ type: 'permission', requestId: 's1:p1', kind: 'edit', canAlwaysAllow: true });
    expect(broker.pendingIds).toEqual(['s1:p1']);
    expect(broker.respond('s1:p1', 'deny')).toBe(true);
    expect(await p).toBe('deny');
    expect(events[1]).toEqual({ type: 'permissionResolved', requestId: 's1:p1', decision: 'deny', by: 'user' });
    expect(broker.respond('s1:p1', 'allow')).toBe(false);
  });

  it('"Always" approves later requests of the same kind without a prompt', async () => {
    const { broker, events } = setup();
    const first = broker.request(edit);
    broker.respond('s1:p1', 'allowAlways');
    expect(await first).toBe('allowAlways');
    expect(await broker.request({ ...edit, tool: 'other_edit_tool', title: 'Edit b.ts' })).toBe('allow');
    expect(events.at(-1)).toMatchObject({
      type: 'permissionResolved',
      decision: 'allow',
      by: 'rule',
      title: 'Edit b.ts',
    });
    expect(events.filter((e) => e.type === 'permission')).toHaveLength(1);
    // Another kind still asks.
    void broker.request({ kind: 'shell', tool: 'run', title: 'Run x' });
    expect(events.at(-1)).toMatchObject({ type: 'permission', kind: 'shell' });
  });

  it('flagged requests are never auto-approved and Always counts once', async () => {
    const { broker, events } = setup();
    const flagger = broker.addFlagger((r) => (r.path?.startsWith('vault') ? 'writes into the vault' : undefined));
    const a = broker.request(edit);
    broker.respond('s1:p1', 'allowAlways');
    await a;
    const flagged = broker.request({ ...edit, path: 'vault/x.md' });
    expect(events.at(-1)).toMatchObject({ type: 'permission', flag: 'writes into the vault', canAlwaysAllow: false });
    broker.respond(broker.pendingIds[0]!, 'allowAlways');
    expect(await flagged).toBe('allow');
    flagger.dispose();
    expect(await broker.request({ ...edit, path: 'vault/x.md' })).toBe('allow');
  });

  it('dispose (panel closed) and cancelPending (Stop) resolve pending requests as denied', async () => {
    const { broker } = setup();
    const a = broker.request(edit);
    broker.cancelPending();
    expect(await a).toBe('deny');
    const b = broker.request(edit);
    broker.dispose();
    expect(await b).toBe('deny');
    expect(await broker.request(edit)).toBe('deny');
  });
});

describe('unifiedDiff', () => {
  it('makes hunks with context and ignores line endings', () => {
    const before = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'].join('\r\n') + '\r\n';
    const after = ['1', '2', '3', '4', 'five', '6', '7', '8', '9', '10', '11'].join('\n') + '\n';
    const d = unifiedDiff(before, after, { path: 'src\\a.txt' });
    expect(d).toBe(
      [
        '--- a/src/a.txt',
        '+++ b/src/a.txt',
        '@@ -2,9 +2,10 @@',
        ' 2',
        ' 3',
        ' 4',
        '-5',
        '+five',
        ' 6',
        ' 7',
        ' 8',
        ' 9',
        ' 10',
        '+11',
        '',
      ].join('\n'),
    );
    expect(diffStat(d)).toEqual({ added: 2, removed: 1 });
    expect(unifiedDiff('a\n', 'a\r\n')).toBe('');
  });

  it('diffs a new file against /dev/null', () => {
    expect(unifiedDiff(undefined, 'x\ny\n', { path: 'n.ts' })).toBe(
      '--- /dev/null\n+++ b/n.ts\n@@ -0,0 +1,2 @@\n+x\n+y\n',
    );
  });
});
