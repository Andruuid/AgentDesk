import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { PathPolicy } from '../../core/agent/pathPolicy';
import { READ_ONLY_FEEDBACK, decidePermission, toolKind } from './permissionPolicy';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdesk-s35-'));
const repo = path.join(root, 'repo');
const ctx = path.join(root, 'context');
const other = path.join(root, 'other');
for (const d of [repo, ctx, other]) fs.mkdirSync(d);
fs.writeFileSync(path.join(repo, 'a.txt'), 'a');
fs.writeFileSync(path.join(ctx, 'ticket.md'), 't');
fs.writeFileSync(path.join(other, 'secret.txt'), 's');
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const policy = new PathPolicy({ readRoots: [repo, ctx], writeRoots: [repo] });

describe('decidePermission (S-35: read-only until S-36)', () => {
  it('approves reads inside the session folder and context folders', async () => {
    for (const p of [path.join(repo, 'a.txt'), path.join(ctx, 'ticket.md'), 'a.txt']) {
      const r = await decidePermission({ kind: 'read', path: p, intention: 'Read file' }, policy, 'r1');
      expect(r.result).toEqual({ kind: 'approve-once' });
      expect(r.event).toMatchObject({ type: 'permissionResolved', decision: 'allow', by: 'rule', kind: 'read' });
    }
  });

  it('rejects reads outside, and managed-approval reads', async () => {
    const out = await decidePermission({ kind: 'read', path: path.join(other, 'secret.txt') }, policy, 'r2');
    expect(out.result.kind).toBe('reject');
    expect(out.event).toMatchObject({ decision: 'deny', path: path.join(other, 'secret.txt') });
    const managed = await decidePermission(
      { kind: 'read', path: path.join(repo, 'a.txt'), managedApprovalRequired: true },
      policy,
      'r3',
    );
    expect(managed.result.kind).toBe('reject');
  });

  it('rejects writes, shell, url, mcp and unknown kinds with the read-only feedback', async () => {
    const write = await decidePermission({ kind: 'write', fileName: path.join(repo, 'a.txt') }, policy, 'w');
    expect(write.result).toEqual({ kind: 'reject', feedback: READ_ONLY_FEEDBACK });
    expect(write.event).toMatchObject({ decision: 'deny', kind: 'edit', title: `Edit ${path.join(repo, 'a.txt')}` });
    const shell = await decidePermission({ kind: 'shell', fullCommandText: 'git status' }, policy, 's');
    expect(shell.event).toMatchObject({ decision: 'deny', kind: 'shell', command: 'git status' });
    for (const kind of ['url', 'mcp', 'custom-tool', 'memory', 'hook', 'something-new']) {
      expect((await decidePermission({ kind }, policy, kind)).result.kind).toBe('reject');
    }
  });

  it('classifies kinds', () => {
    expect(['read', 'write', 'shell', 'url', 'mcp', 'hook'].map(toolKind)).toEqual([
      'read',
      'edit',
      'shell',
      'web',
      'mcp',
      'other',
    ]);
  });
});
