import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '../../providers/types';
import { PermissionBroker, type PermissionRequest } from './permissionBroker';
import { diffStat, unifiedDiff } from './unifiedDiff';
import { modeRuleKinds } from '../../providers/modes';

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

  it('awaits async flaggers; a flagged request still prompts while "Always" is active (S-24 AC4)', async () => {
    const { broker, events } = setup();
    const first = broker.request(edit);
    broker.respond('s1:p1', 'allowAlways');
    await first;
    broker.addFlagger(async (r) => (r.content?.includes('secret') ? 'copies vault file ticket.md' : undefined));
    expect(await broker.request({ ...edit, content: 'fine' })).toBe('allow');
    expect(events.at(-1)).toMatchObject({ type: 'permissionResolved', by: 'rule' });
    const flagged = broker.request({ ...edit, content: 'the secret' });
    await new Promise((r) => setTimeout(r, 0));
    expect(events.at(-1)).toMatchObject({
      type: 'permission',
      flag: 'copies vault file ticket.md',
      canAlwaysAllow: false,
    });
    broker.respond(broker.pendingIds[0]!, 'allowAlways');
    expect(await flagged).toBe('allow');
  });

  it('a failing flagger flags the request instead of approving it', async () => {
    const { broker, events } = setup();
    broker.addFlagger(() => {
      throw new Error('boom');
    });
    void broker.request(edit);
    expect(events.at(-1)).toMatchObject({ type: 'permission', flag: 'could not be checked for vault content' });
    const { broker: b2, events: e2 } = setup();
    b2.addFlagger(() => Promise.reject(new Error('boom')));
    void b2.request(edit);
    await new Promise((r) => setTimeout(r, 0));
    expect(e2.at(-1)).toMatchObject({ type: 'permission', flag: 'could not be checked for vault content' });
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

describe('PermissionBroker mode rules', () => {
  it('acceptEdits pre-approves edits only; bypass every kind; default asks again', async () => {
    const { broker, events } = setup();
    broker.setModeRules(modeRuleKinds('acceptEdits'), 'acceptEdits');
    expect(await broker.request(edit)).toBe('allow');
    expect(events.at(-1)).toMatchObject({ type: 'permissionResolved', by: 'rule', mode: 'acceptEdits' });
    void broker.request({ kind: 'shell', tool: 'run', title: 'Run x' });
    expect(events.at(-1)).toMatchObject({ type: 'permission', kind: 'shell' });
    broker.cancelPending();
    broker.setModeRules(modeRuleKinds('bypass'), 'bypass');
    expect(await broker.request({ kind: 'shell', tool: 'run', title: 'Run x' })).toBe('allow');
    expect(broker.alwaysAllowed.size).toBe(0);
    broker.setModeRules(modeRuleKinds('default'), 'default');
    void broker.request(edit);
    expect(events.at(-1)).toMatchObject({ type: 'permission', kind: 'edit' });
  });

  it('a flagged request still prompts in bypass', async () => {
    const { broker, events } = setup();
    broker.addFlagger((r) => (r.path?.startsWith('vault') ? 'writes into the vault' : undefined));
    broker.setModeRules(modeRuleKinds('bypass'), 'bypass');
    const flagged = broker.request({ ...edit, path: 'vault/x.md' });
    expect(events.at(-1)).toMatchObject({ type: 'permission', flag: 'writes into the vault', canAlwaysAllow: false });
    broker.respond(broker.pendingIds[0]!, 'deny');
    expect(await flagged).toBe('deny');
  });
});
