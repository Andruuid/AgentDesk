// Runs in Node: wrapUp.ts and sessionPersistence.ts import vscode only as a type.
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newSessionMeta, type SessionDocument } from '../../core/session/sessionFile';
import { Catalog } from '../../core/vault/catalog';
import { inboxSessionsDir, itemSessionsDir, readSession, SessionFileWriter } from '../../core/vault/sessionRepo';
import { SharedLock } from '../../core/vault/sharedLock';
import { WriteLock } from '../../core/vault/writeLock';
import { HANDOFF_FILE, HANDOFF_PREV_FILE, parseHandoff } from '../../core/workflow/handoff';
import type { AgentProvider } from '../../providers/types';
import type { HostToWebview } from '../../shared/protocol/chat';
import { type PersistenceDeps, SessionPersistence } from './sessionPersistence';
import { WrapUpModule } from './wrapUp';

let root: string;
let itemDir: string;
let deps: PersistenceDeps;

const log = {
  info: () => undefined,
  error: () => undefined,
  warn: () => undefined,
} as unknown as PersistenceDeps['log'];
const ANSWER = '## Done\n- Fixed rounding\n\n## Open questions\n- Cap?\n\n## Next steps\n- Add tests\n';

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-wrapup-'));
  itemDir = path.join(root, 'projects', 'shop', 'items', 'SHOP-1-x');
  await fs.mkdir(itemDir, { recursive: true });
  const writeLock = new WriteLock();
  writeLock.unlock();
  const catalog = new Catalog();
  await catalog.load(root);
  deps = { writeLock, vaultLock: new SharedLock(path.join(root, '.lock')), catalog, log };
});

afterEach(async () => {
  deps.catalog.dispose();
  await fs.rm(root, { recursive: true, force: true });
});

interface Setup {
  ask?: AgentProvider['ask'];
  inbox?: boolean;
  /** Simulates "Cancel" on the progress notification once the request runs. */
  cancel?: boolean;
}

async function setup(o: Setup = {}) {
  const doc: SessionDocument = {
    meta: newSessionMeta({ id: 's1', provider: 'echo', workItem: o.inbox ? undefined : 'shop/SHOP-1-x' }),
    turns: [],
  };
  const writer = new SessionFileWriter(o.inbox ? inboxSessionsDir(root) : itemSessionsDir(itemDir), deps);
  const notices: { level: string; text: string }[] = [];
  const posts: HostToWebview[] = [];
  const view = {
    setTitle: () => undefined,
    notice: (level: 'info' | 'warning' | 'error', text: string) => notices.push({ level, text }),
    post: (m: HostToWebview) => posts.push(m),
  };
  const provider = { id: 'echo', label: 'Echo', ask: o.ask } as unknown as AgentProvider;
  // No provider for persistence: its auto-title request would call `ask` too.
  const persistence = new SessionPersistence(doc, writer, deps, view, undefined);
  // One saved exchange to summarize.
  persistence.onUserMessage('fix the rounding');
  for (const e of [
    { type: 'turnStart', turnId: 't1' },
    { type: 'message', messageId: 'm1', text: 'Fixed.' },
    { type: 'done', reason: 'completed' },
  ] as const)
    persistence.onEvent(e);
  await persistence.whenSaved();
  const m = new WrapUpModule({
    doc,
    provider,
    persistence,
    item: () => (o.inbox ? undefined : { dir: itemDir, title: 'Checkout' }),
    writeLock: deps.writeLock,
    view,
    progress: (_title, run) => {
      const ctl = new AbortController();
      const p = run(ctl.signal);
      if (o.cancel) ctl.abort();
      return p;
    },
    log,
    now: () => new Date('2026-11-28T10:02:00.000Z'),
  });
  return { m, doc, writer, notices, posts };
}

describe('WrapUpModule (S-26)', () => {
  it('saves the summary and writes handoff.md with the 3 sections and a session link; keeps the old one (AC1)', async () => {
    await fs.writeFile(path.join(itemDir, HANDOFF_FILE), 'old handoff');
    const { m, writer, posts } = await setup({ ask: async () => ANSWER });
    m.onReady();
    expect(posts.at(-1)).toEqual({ type: 'wrapUp', available: true, running: false });
    const r = await m.run();
    expect(r.ok).toBe(true);
    const saved = await readSession(writer.file!);
    expect(saved.meta?.summary).toContain('## Open questions\n\n- Cap?');
    const handoff = parseHandoff(await fs.readFile(path.join(itemDir, HANDOFF_FILE), 'utf8'));
    expect(handoff).toMatchObject({
      session: 's1',
      sessionFile: `sessions/${path.basename(writer.file!)}`,
      sections: { done: '- Fixed rounding', openQuestions: '- Cap?', nextSteps: '- Add tests' },
    });
    expect(await fs.readFile(path.join(itemDir, HANDOFF_PREV_FILE), 'utf8')).toBe('old handoff');
    expect(posts.filter((p) => p.type === 'wrapUp').map((p) => p.type === 'wrapUp' && p.running)).toEqual([
      false,
      true,
      false,
    ]);
  });

  it('a failed provider call leaves handoff.md and the summary unchanged and says why (AC2)', async () => {
    await fs.writeFile(path.join(itemDir, HANDOFF_FILE), 'old handoff');
    const { m, writer, notices } = await setup({
      ask: async () => {
        throw new Error('rate limited');
      },
    });
    const r = await m.run();
    expect(r).toEqual({ ok: false, cancelled: false, reason: 'rate limited' });
    expect(notices.at(-1)?.text).toBe('Wrap Up failed: rate limited. handoff.md was not changed.');
    expect(await fs.readFile(path.join(itemDir, HANDOFF_FILE), 'utf8')).toBe('old handoff');
    expect(await fs.readdir(itemDir)).not.toContain(HANDOFF_PREV_FILE);
    expect((await readSession(writer.file!)).meta?.summary).toBeUndefined();
  });

  it('cancelling the request writes nothing', async () => {
    const { m, notices } = await setup({
      cancel: true,
      ask: (_p, opts) =>
        new Promise((_, reject) => opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')))),
    });
    const r = await m.run();
    expect(r).toMatchObject({ ok: false, cancelled: true });
    expect(notices.at(-1)).toMatchObject({ level: 'info', text: expect.stringMatching(/cancelled/) });
    expect(await fs.readdir(itemDir)).not.toContain(HANDOFF_FILE);
  });

  it('an empty answer or a write-locked vault writes nothing', async () => {
    const empty = await setup({ ask: async () => '  ' });
    expect(await empty.m.run()).toMatchObject({ ok: false, reason: 'the provider returned an empty summary' });
    let asked = 0;
    const locked = await setup({ ask: async () => (asked++, ANSWER) });
    deps.writeLock.lock('inside-work-tree', 'inside a repo');
    expect(await locked.m.run()).toMatchObject({ ok: false, reason: 'the vault is write-locked' });
    expect(asked).toBe(0);
    expect(await fs.readdir(itemDir)).not.toContain(HANDOFF_FILE);
  });

  it('Inbox sessions get the summary only, no handoff.md', async () => {
    const { m, writer } = await setup({ inbox: true, ask: async () => ANSWER });
    const r = await m.run();
    expect(r).toMatchObject({ ok: true, handoffFile: undefined });
    expect((await readSession(writer.file!)).meta?.summary).toContain('Add tests');
    expect(await fs.readdir(itemDir)).toEqual([]);
  });

  it('a provider without ask has no button and explains', async () => {
    const { m, posts, notices } = await setup();
    m.onReady();
    expect(posts.at(-1)).toEqual({ type: 'wrapUp', available: false, running: false });
    expect(await m.run()).toMatchObject({ ok: false });
    expect(notices.at(-1)?.text).toMatch(/can't write summaries/);
  });
});
