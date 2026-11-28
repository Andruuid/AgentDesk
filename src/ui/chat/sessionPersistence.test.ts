// Runs in Node: sessionPersistence.ts imports vscode only as a type.
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newSessionMeta, type SessionDocument } from '../../core/session/sessionFile';
import { Catalog } from '../../core/vault/catalog';
import { inboxSessionsDir, readSession, SessionFileWriter } from '../../core/vault/sessionRepo';
import { SharedLock } from '../../core/vault/sharedLock';
import { WriteLock } from '../../core/vault/writeLock';
import type { AgentEvent, AgentProvider } from '../../providers/types';
import { historyItems, type PersistenceDeps, SessionPersistence } from './sessionPersistence';

let root: string;
let deps: PersistenceDeps;
let titles: string[];
let notices: string[];

const log = {
  info: () => undefined,
  error: () => undefined,
  warn: () => undefined,
} as unknown as PersistenceDeps['log'];

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-persist-'));
  await fs.mkdir(path.join(root, 'projects'), { recursive: true });
  const writeLock = new WriteLock();
  writeLock.unlock();
  const catalog = new Catalog();
  await catalog.load(root);
  deps = { writeLock, vaultLock: new SharedLock(path.join(root, '.lock')), catalog, log };
  titles = [];
  notices = [];
});

afterEach(async () => {
  deps.catalog.dispose();
  await fs.rm(root, { recursive: true, force: true });
});

function setup(ask?: AgentProvider['ask']): { p: SessionPersistence; doc: SessionDocument; writer: SessionFileWriter } {
  const doc: SessionDocument = { meta: newSessionMeta({ id: 's1', provider: 'echo' }), turns: [] };
  const writer = new SessionFileWriter(inboxSessionsDir(root), deps);
  const provider = { ask } as unknown as AgentProvider;
  const view = { setTitle: (t: string) => titles.push(t), notice: (_l: string, t: string) => notices.push(t) };
  return { p: new SessionPersistence(doc, writer, deps, view, provider), doc, writer };
}

async function exchange(p: SessionPersistence, user: string, reply: string, n: number): Promise<void> {
  p.onUserMessage(user);
  const events: AgentEvent[] = [
    { type: 'turnStart', turnId: `t${n}` },
    { type: 'textDelta', messageId: `m${n}`, text: reply },
    { type: 'message', messageId: `m${n}`, text: reply },
    { type: 'done', reason: 'completed', text: reply },
  ];
  for (const e of events) p.onEvent(e);
  // Deterministic: waits for the turn-end save itself (and the title request), not for a fixed delay.
  await p.whenSaved();
}

describe('SessionPersistence', () => {
  it('saves at turn end, titles after the first exchange and renames the file; the tree sees it', async () => {
    const { p, writer } = setup(async () => '"Checkout discount rule analysis please now."');
    p.onUserMessage('hello there, please look at the discount rules');
    p.onEvent({ type: 'turnStart', turnId: 't1' });
    p.onEvent({ type: 'textDelta', messageId: 'm1', text: 'Sure' });
    expect(writer.file).toBeUndefined(); // nothing written mid-turn
    p.onEvent({ type: 'message', messageId: 'm1', text: 'Sure.' });
    p.onEvent({ type: 'done', reason: 'completed' });
    await p.whenSaved();
    expect(titles).toEqual(['Hello there, please look at the', 'Checkout discount rule analysis please now']);
    expect(path.basename(writer.file!)).toMatch(/^\d{4}-\d\d-\d\d-\d{4}-checkout-discount-rule-analysis-please\.md$/);
    expect(await fs.readdir(inboxSessionsDir(root))).toHaveLength(1);
    expect(deps.catalog.inboxSessions().map((s) => s.title)).toEqual(['Checkout discount rule analysis please now']);

    // Later turns never re-title.
    await exchange(p, 'second question', 'second answer', 2);
    expect(titles).toHaveLength(2);
    expect((await readSession(writer.file!)).turns).toHaveLength(4);
  });

  it('falls back to the derived title; a manual rename is never auto-changed', async () => {
    const { p, writer, doc } = setup(async () => {
      throw new Error('no model');
    });
    await p.rename('My name');
    expect(writer.file).toBeUndefined(); // nothing to save yet
    await exchange(p, 'what is this', 'an answer', 1);
    expect(doc.meta).toMatchObject({ title: 'My name', titleSource: 'manual' });
    expect(path.basename(writer.file!)).toMatch(/-my-name\.md$/);

    const other = setup(async () => {
      throw new Error('no model');
    });
    await exchange(other.p, 'derive me from this message text please', 'ok', 1);
    expect(other.doc.meta.title).toBe('Derive me from this message text');
    await other.p.rename('Renamed');
    expect(path.basename(other.writer.file!)).toMatch(/-renamed\.md$/);
    expect((await readSession(other.writer.file!)).meta?.titleSource).toBe('manual');
  });

  it('moving an open session keeps saving to the new path', async () => {
    const { p, writer } = setup();
    await exchange(p, 'q', 'a', 1);
    const target = path.join(root, 'projects', 'shop', 'items', 'X-1', 'sessions');
    await p.moveTo(target, 'shop/X-1');
    expect(path.dirname(writer.file!)).toBe(target);
    await exchange(p, 'q2', 'a2', 2);
    const parsed = await readSession(writer.file!);
    expect(parsed.meta?.workItem).toBe('shop/X-1');
    expect(parsed.turns).toHaveLength(4);
    expect(await fs.readdir(inboxSessionsDir(root))).toEqual([]);
  });

  it('a write-locked vault shows one "not saved" notice and retries next turn', async () => {
    const { p, writer } = setup();
    deps.writeLock.lock('inside-work-tree', 'inside a repo');
    await exchange(p, 'q', 'a', 1);
    await exchange(p, 'q2', 'a2', 2);
    expect(writer.file).toBeUndefined();
    expect(notices).toHaveLength(1);
    deps.writeLock.unlock();
    await exchange(p, 'q3', 'a3', 3);
    expect((await readSession(writer.file!)).turns).toHaveLength(6);
  });

  it('records the names of attached files on the user turn, not their content (S-25)', async () => {
    const { p, writer } = setup();
    p.onUserMessage('look at these', ['@src/checkout.ts', '#ticket.md']);
    for (const e of [
      { type: 'turnStart', turnId: 't1' },
      { type: 'message', messageId: 'm1', text: 'ok' },
      { type: 'done', reason: 'completed' },
    ] as AgentEvent[])
      p.onEvent(e);
    await p.whenSaved();
    const raw = await fs.readFile(writer.file!, 'utf8');
    expect(raw).toContain('"attachments":["@src/checkout.ts","#ticket.md"]');
    const parsed = await readSession(writer.file!);
    expect(historyItems(parsed.turns)[0]).toEqual({
      role: 'user',
      text: 'look at these',
      attachments: ['@src/checkout.ts', '#ticket.md'],
      turn: 0,
    });
  });
});
