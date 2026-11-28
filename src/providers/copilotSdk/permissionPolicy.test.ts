// Permission request shapes recorded from the Copilot SDK (S-00 run and the
// @microsoft/copilot-sdk 2.0.4 PermissionRequest* types), paths swapped for
// temp folders.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { PathPolicy } from '../../core/agent/pathPolicy';
import { PermissionBroker } from '../../core/agent/permissionBroker';
import { checkWrite, flagReason } from '../../core/safety/vaultLeakDetector';
import type { AgentEvent } from '../types';
import {
  DENIED_FEEDBACK,
  MANAGED_FLAG,
  UNSUPPORTED_FEEDBACK,
  decidePermission,
  toolKind,
  type SdkPermissionRequest,
} from './permissionPolicy';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentdesk-s36-')));
const repo = path.join(root, 'repo');
const vault = path.join(root, 'vault');
const ctx = path.join(vault, 'p', 'item', 'context');
const other = path.join(root, 'other');
for (const d of [repo, ctx, other]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(repo, 'a.txt'), 'a');
fs.writeFileSync(path.join(ctx, 'ticket.md'), 't');
fs.writeFileSync(path.join(other, 'secret.txt'), 's');
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const policy = new PathPolicy({ readRoots: [repo, ctx], writeRoots: [repo] });

function setup() {
  const events: AgentEvent[] = [];
  // Resolves waiters on the next `permission` event. decidePermission awaits
  // fs.realpath (libuv thread pool) before it asks, so under a loaded parallel
  // run the prompt can show up well after one macrotask: wait for the event
  // itself (or for the decision to settle without a prompt), never a timer.
  let onPermission: (() => void) | undefined;
  const push = (e: AgentEvent) => {
    events.push(e);
    if (e.type === 'permission') onPermission?.();
  };
  const broker = new PermissionBroker({ emit: push, idPrefix: 's' });
  // The S-24 flagger's path / command part (vaultSafety.ts).
  broker.addFlagger((r) => flagReason(checkWrite({ path: r.path, command: r.command }, { vaultRoot: vault })));
  let n = 0;
  const deps = {
    policy,
    cwd: repo,
    ask: (q: Parameters<PermissionBroker['request']>[0]) => broker.request(q),
    emit: push,
    nextId: () => `s:r${++n}`,
  };
  /** Starts a decision and answers its prompt (when one shows) with `answer`. */
  const decide = async (req: SdkPermissionRequest, answer?: 'allow' | 'allowAlways' | 'deny') => {
    const before = events.length;
    const prompted = new Promise<void>((r) => (onPermission = r));
    const p = decidePermission(req, deps);
    await Promise.race([
      prompted,
      p.then(
        () => undefined,
        () => undefined,
      ),
    ]);
    onPermission = undefined;
    const asked = events.slice(before).find((e) => e.type === 'permission');
    if (asked?.type === 'permission' && answer) broker.respond(asked.requestId, answer);
    return { outcome: await p, asked, emitted: events.slice(before) };
  };
  return { events, broker, decide };
}

const write = (file: string, before: string, after: string): SdkPermissionRequest => ({
  kind: 'write',
  toolCallId: 'call_w',
  intention: 'Edit file',
  fileName: file,
  diff: `--- a/${path.basename(file)}\n+++ b/${path.basename(file)}\n@@ -1 +1 @@\n-${before}\n+${after}\n`,
  fileEdits: [{ before: { path: file, content: before }, after: { path: file, content: after } }],
  canOfferSessionApproval: true,
});

const shell = (command: string, possiblePaths: string[] = []): SdkPermissionRequest => ({
  kind: 'shell',
  toolCallId: 'call_s',
  fullCommandText: command,
  intention: 'Copy the ticket',
  possiblePaths,
  canOfferSessionApproval: true,
});

describe('decidePermission (S-36)', () => {
  it('approves reads inside the session folder and context folders by rule, without a prompt', async () => {
    const { decide } = setup();
    for (const p of [path.join(repo, 'a.txt'), path.join(ctx, 'ticket.md'), 'a.txt']) {
      const r = await decide({ kind: 'read', path: p, intention: 'Read file' });
      expect(r.outcome.result).toEqual({ kind: 'approve-once' });
      expect(r.asked).toBeUndefined();
      expect(r.emitted[0]).toMatchObject({ type: 'permissionResolved', decision: 'allow', by: 'rule', kind: 'read' });
    }
  });

  it('asks for a read outside, and for a managed-approval read even inside (flagged)', async () => {
    const { decide } = setup();
    const out = await decide({ kind: 'read', path: path.join(other, 'secret.txt') }, 'deny');
    expect(out.asked).toMatchObject({ kind: 'read', path: path.join(other, 'secret.txt') });
    expect(out.outcome.result).toEqual({ kind: 'reject', feedback: DENIED_FEEDBACK });
    const managed = await decide(
      { kind: 'read', path: path.join(repo, 'a.txt'), managedApprovalRequired: true },
      'allow',
    );
    expect(managed.asked).toMatchObject({ flag: MANAGED_FLAG, canAlwaysAllow: false });
    expect(managed.outcome.result).toEqual({ kind: 'approve-once' });
  });

  it('a write shows the prompt with the SDK diff; approve returns the planned before/after, deny rejects', async () => {
    const { decide } = setup();
    const file = path.join(repo, 'a.txt');
    const ok = await decide(write(file, 'a', 'b'), 'allow');
    expect(ok.asked).toMatchObject({
      type: 'permission',
      callId: 'call_w',
      kind: 'edit',
      title: `Edit ${file}`,
      path: file,
      detail: 'Edit file · +1 −1 lines',
      canAlwaysAllow: true,
    });
    expect((ok.asked as { diff?: string }).diff).toContain('+b');
    expect(ok.outcome).toEqual({
      result: { kind: 'approve-once' },
      proposed: [{ path: file, before: 'a', after: 'b' }],
    });
    const no = await decide(write(file, 'a', 'c'), 'deny');
    expect(no.outcome).toEqual({ result: { kind: 'reject', feedback: DENIED_FEEDBACK } });
  });

  it('Always is an AgentDesk session rule per kind; the SDK is still answered approve-once', async () => {
    const { decide } = setup();
    const file = path.join(repo, 'a.txt');
    await decide(write(file, 'a', 'b'), 'allowAlways');
    const next = await decide(write(file, 'b', 'c'));
    expect(next.asked).toBeUndefined();
    expect(next.emitted).toEqual([
      expect.objectContaining({ type: 'permissionResolved', decision: 'allow', by: 'rule', kind: 'edit' }),
    ]);
    expect(next.outcome.result).toEqual({ kind: 'approve-once' });
    // Shell is another kind: it still asks.
    const sh = await decide(shell('npm test'), 'allow');
    expect(sh.asked).toMatchObject({ kind: 'shell', command: 'npm test' });
  });

  it('flags a vault-targeting write and a shell command naming a vault path; Always never covers them', async () => {
    const { decide } = setup();
    await decide(write(path.join(repo, 'a.txt'), 'a', 'b'), 'allowAlways');
    await decide(shell('npm test'), 'allowAlways');
    const vw = await decide(write(path.join(ctx, 'ticket.md'), 't', 'x'), 'allowAlways');
    expect(vw.asked).toMatchObject({ flag: 'writes into the vault', canAlwaysAllow: false });
    const cmd = `copy "${path.join(ctx, 'ticket.md')}" .`;
    const sh = await decide(shell(cmd), 'allow');
    expect(sh.asked).toMatchObject({ kind: 'shell', command: cmd, flag: 'names a vault path' });
    // Asked again next time, even after an "Always" answer to a flagged one.
    const again = await decide(write(path.join(ctx, 'ticket.md'), 'x', 'y'), 'deny');
    expect(again.asked).toMatchObject({ flag: 'writes into the vault' });
  });

  it('passes multi-file write paths and resolved shell paths to the flaggers', async () => {
    const seen: unknown[] = [];
    const broker = new PermissionBroker({ emit: () => undefined });
    broker.addFlagger((r) => void seen.push({ paths: r.paths, content: r.content }));
    const deps = { policy, cwd: repo, ask: (q: never) => broker.request(q), emit: () => undefined, nextId: () => 'x' };
    const a = path.join(repo, 'a.txt');
    const b = path.join(repo, 'b.txt');
    void decidePermission(
      {
        kind: 'write',
        fileName: a,
        fileEdits: [
          { before: { path: a, content: '1' }, after: { path: a, content: '2' } },
          { after: { path: b, content: 'new' } },
        ],
      },
      deps,
    );
    void decidePermission(shell('cp ../x y', ['../x', 'y']), deps);
    expect(seen).toEqual([
      { paths: [b], content: '2\nnew' },
      { paths: [path.resolve(repo, '../x'), path.join(repo, 'y')], content: undefined },
    ]);
    broker.dispose();
  });

  it('turns canOfferSessionApproval: false into no "Always"', async () => {
    const { decide } = setup();
    const r = await decide({ ...shell('rm -rf out'), canOfferSessionApproval: false }, 'deny');
    expect(r.asked).toMatchObject({ canAlwaysAllow: false });
  });

  it('rejects memory, hook, extension and unknown kinds by rule', async () => {
    const { decide } = setup();
    for (const kind of ['memory', 'hook', 'extension-management', 'workflow', 'something-new']) {
      const r = await decide({ kind });
      expect(r.outcome.result).toEqual({ kind: 'reject', feedback: UNSUPPORTED_FEEDBACK });
      expect(r.asked).toBeUndefined();
      expect(r.emitted[0]).toMatchObject({ type: 'permissionResolved', decision: 'deny', by: 'rule' });
    }
  });

  it('classifies kinds by request kind', () => {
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
