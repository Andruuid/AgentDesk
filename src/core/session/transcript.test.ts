import { describe, expect, it } from 'vitest';
import { newSessionMeta, parseSessionFile, serializeSessionFile, type SessionDocument } from './sessionFile';
import { TranscriptRecorder, UNFINISHED_TOOL_TEXT } from './transcript';

function doc(): SessionDocument {
  return { meta: newSessionMeta({ id: 's-1', provider: 'copilot', now: new Date('2026-11-28T09:15:00Z') }), turns: [] };
}

describe('TranscriptRecorder: tools, permissions and file edits (S-22)', () => {
  it('records a tool turn before its permission and file edit, with the full output', () => {
    const d = doc();
    const r = new TranscriptRecorder(d);
    r.userMessage('fix the rate');
    r.apply({ type: 'turnStart', turnId: 't1' });
    r.apply({
      type: 'toolCall',
      callId: 'c1',
      tool: 'propose_edit',
      kind: 'edit',
      title: 'Edit a.ts',
      input: { path: 'a.ts' },
    });
    r.apply({
      type: 'permission',
      requestId: 'p1',
      callId: 'c1',
      kind: 'edit',
      title: 'Edit a.ts',
      path: 'C:/r/a.ts',
      canAlwaysAllow: true,
    });
    r.apply({ type: 'permissionResolved', requestId: 'p1', decision: 'allow', by: 'user' });
    r.apply({
      type: 'fileEdit',
      callId: 'c1',
      path: 'C:/r/a.ts',
      op: 'edit',
      phase: 'applied',
      before: 'a\n',
      after: 'b\n',
    });
    r.apply({ type: 'toolResult', callId: 'c1', ok: true, output: 'applied'.repeat(20_000) });
    r.apply({
      type: 'permissionResolved',
      requestId: 'p2',
      decision: 'allow',
      by: 'rule',
      kind: 'edit',
      title: 'Edit b.ts',
    });
    expect(r.apply({ type: 'done', reason: 'completed' })).toBe('turnEnd');

    expect(d.turns.map((t) => t.kind)).toEqual(['user', 'tool', 'permission', 'fileEdit', 'permission']);
    expect(d.turns[1]).toMatchObject({ kind: 'tool', ok: true, toolKind: 'edit', input: { path: 'a.ts' } });
    expect(d.turns[1]!.kind === 'tool' && d.turns[1]!.output.length).toBe(140_000);
    expect(d.turns[2]).toMatchObject({
      kind: 'permission',
      title: 'Edit a.ts',
      path: 'C:/r/a.ts',
      decision: 'allow',
      by: 'user',
    });
    expect(d.turns[3]).toMatchObject({ kind: 'fileEdit', op: 'edit', diff: expect.stringContaining('-a\n+b') });
    expect(d.turns[4]).toMatchObject({ kind: 'permission', title: 'Edit b.ts', by: 'rule' });

    // Round-trips through the file format.
    const parsed = parseSessionFile(serializeSessionFile(d));
    expect(parsed.problems).toEqual([]);
    expect(parsed.turns).toEqual(d.turns);
  });

  it('records shell calls as shell turns and marks unfinished calls at turn end', () => {
    const d = doc();
    const r = new TranscriptRecorder(d);
    r.userMessage('x');
    r.apply({
      type: 'toolCall',
      callId: 'c1',
      tool: 'powershell',
      kind: 'shell',
      title: 'git status',
      input: { command: 'git status' },
    });
    r.apply({ type: 'toolResult', callId: 'c1', ok: true, output: 'clean', exitCode: 0 });
    r.apply({ type: 'toolCall', callId: 'c2', tool: 'read_file', kind: 'read', title: 'Read a', input: {} });
    r.apply({ type: 'done', reason: 'aborted' });
    expect(d.turns[1]).toMatchObject({ kind: 'shell', command: 'git status', output: 'clean', exitCode: 0 });
    expect(d.turns[2]).toMatchObject({ kind: 'tool', ok: false, error: UNFINISHED_TOOL_TEXT });
  });
});
