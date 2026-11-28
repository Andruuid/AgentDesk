import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newSessionMeta, serializeSessionFile, type SessionDocument } from '../session/sessionFile';
import { Catalog } from './catalog';
import {
  SESSION_HEAD_BYTES,
  SessionFileWriter,
  inboxSessionsDir,
  listSessions,
  pathKey,
  readSession,
  readSessionEntry,
  sessionLocationOf,
} from './sessionRepo';
import { SharedLock } from './sharedLock';
import { WriteLock } from './writeLock';

let root: string;
let deps: { writeLock: WriteLock; vaultLock: SharedLock };

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-sessions-'));
  const writeLock = new WriteLock();
  writeLock.unlock();
  deps = { writeLock, vaultLock: new SharedLock(path.join(root, '.runtime', 'vault.lock')) };
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

const created = new Date(2026, 10, 28, 9, 15);

function doc(title = 'New session', workItem?: string): SessionDocument {
  return {
    meta: { ...newSessionMeta({ id: `id-${title}`, provider: 'echo', workItem, now: created }), title },
    turns: [
      { kind: 'user', text: 'hi' },
      { kind: 'assistant', text: 'hello' },
    ],
  };
}

async function writeItem(slug: string, folder: string): Promise<string> {
  await fs.mkdir(path.join(root, 'projects', slug), { recursive: true });
  await fs.writeFile(path.join(root, 'projects', slug, 'project.md'), `---\nname: ${slug}\n---\n`);
  const dir = path.join(root, 'projects', slug, 'items', folder);
  await fs.mkdir(path.join(dir, 'sessions'), { recursive: true });
  await fs.writeFile(path.join(dir, 'item.md'), `---\ntitle: ${folder}\nphase: New\n---\n`);
  return dir;
}

describe('SessionFileWriter', () => {
  it('names the file from created + title, renames it when the title changes, keeps one file', async () => {
    const dir = inboxSessionsDir(root);
    const w = new SessionFileWriter(dir, deps);
    const d = doc();
    const first = await w.save(d);
    expect(path.basename(first.file)).toBe('2026-11-28-0915-new-session.md');
    expect(first.previous).toBeUndefined();

    d.meta.title = 'Analyse discount rules';
    const second = await w.save(d);
    expect(path.basename(second.file)).toBe('2026-11-28-0915-analyse-discount-rules.md');
    expect(second.previous).toBe(first.file);
    expect(await fs.readdir(dir)).toEqual(['2026-11-28-0915-analyse-discount-rules.md']);
    const parsed = await readSession(second.file);
    expect(parsed.meta?.title).toBe('Analyse discount rules');
    expect(parsed.turns).toHaveLength(2);

    // Same title again: no rename.
    expect((await w.save(d)).previous).toBeUndefined();
  });

  it('adds -2 when another session already has the name', async () => {
    const dir = inboxSessionsDir(root);
    const a = await new SessionFileWriter(dir, deps).save(doc('Same'));
    const b = await new SessionFileWriter(dir, deps).save(doc('Same'));
    expect(path.basename(a.file)).toBe('2026-11-28-0915-same.md');
    expect(path.basename(b.file)).toBe('2026-11-28-0915-same-2.md');
  });

  it('moves the file to another item and keeps saving there', async () => {
    const itemDir = await writeItem('shop', 'SHOP-1-x');
    const w = new SessionFileWriter(inboxSessionsDir(root), deps);
    const d = doc('Move me');
    const { file } = await w.save(d);
    d.meta.workItem = 'shop/SHOP-1-x';
    const moved = await w.moveTo(path.join(itemDir, 'sessions'), d);
    expect(moved.previous).toBe(file);
    expect(moved.file).toBe(path.join(itemDir, 'sessions', path.basename(file)));
    await expect(fs.stat(file)).rejects.toThrow();
    d.turns.push({ kind: 'user', text: 'after the move' });
    expect((await w.save(d)).file).toBe(moved.file);
    expect((await readSession(moved.file)).meta?.workItem).toBe('shop/SHOP-1-x');
  });

  it('writes nothing while the vault is write-locked', async () => {
    deps.writeLock.lock('inside-work-tree', 'inside a repo');
    await expect(new SessionFileWriter(inboxSessionsDir(root), deps).save(doc())).rejects.toThrow(/write-locked/);
    await expect(fs.stat(inboxSessionsDir(root))).rejects.toThrow();
  });
});

describe('reading sessions', () => {
  it('reads only the first few KB for the catalog and lists newest first', async () => {
    const dir = inboxSessionsDir(root);
    const big = doc('Big one');
    big.turns.push({ kind: 'assistant', text: 'x'.repeat(SESSION_HEAD_BYTES * 20) });
    const older = doc('Older');
    older.meta.created = new Date(2026, 0, 1).toISOString();
    const { file } = await new SessionFileWriter(dir, deps).save(big);
    await new SessionFileWriter(dir, deps).save(older);
    await fs.writeFile(path.join(dir, 'broken.md'), 'no front-matter');

    const readFile = vi.spyOn(fs, 'readFile');
    const list = await listSessions({ dir, itemId: undefined });
    expect(readFile).not.toHaveBeenCalled();
    expect(list.map((s) => s.title)).toEqual(['Big one', 'Older', 'broken']);
    expect(list[2]?.warning).toBe('no front-matter');
    expect(await readSessionEntry(path.join(dir, 'gone.md'), undefined)).toBeUndefined();
    expect((await readSessionEntry(file, undefined))?.id).toBe('id-Big one');
  });

  it('maps paths to locations and compares paths case-insensitively on Windows', () => {
    const f = path.join(root, 'projects', 'shop', 'items', 'SHOP-1', 'sessions', 'a.md');
    expect(sessionLocationOf(root, f)).toEqual({ dir: path.dirname(f), itemId: 'shop/SHOP-1' });
    expect(sessionLocationOf(root, path.join(root, 'inbox', 'sessions', 'b.md'))?.itemId).toBeUndefined();
    expect(sessionLocationOf(root, path.join(root, 'projects', 'shop', 'project.md'))).toBeUndefined();
    expect(pathKey('C:\\Vault\\Inbox\\', 'win32')).toBe(pathKey('c:\\vault\\inbox', 'win32'));
  });
});

describe('Catalog sessions', () => {
  it('loads sessions of items and the Inbox and applies watcher batches', async () => {
    const itemDir = await writeItem('shop', 'SHOP-1-x');
    const sessions = path.join(itemDir, 'sessions');
    const a = await new SessionFileWriter(sessions, deps).save(doc('First', 'shop/SHOP-1-x'));
    const inbox = await new SessionFileWriter(inboxSessionsDir(root), deps).save(doc('Quick chat'));
    const catalog = new Catalog();
    await catalog.load(root);
    expect(catalog.sessionsOfItem('shop/SHOP-1-x').map((s) => s.title)).toEqual(['First']);
    expect(catalog.inboxSessions().map((s) => s.title)).toEqual(['Quick chat']);
    expect(catalog.sessionByFile(inbox.file.toUpperCase())?.id).toBe(
      process.platform === 'linux' ? undefined : 'id-Quick chat',
    );
    expect(catalog.sessionById('id-First')?.file).toBe(a.file);

    // A new, newer session file: one batch, only that file.
    const later = doc('Second', 'shop/SHOP-1-x');
    later.meta.created = new Date(2026, 10, 29).toISOString();
    const b = await new SessionFileWriter(sessions, deps).save(later);
    const events: unknown[] = [];
    catalog.onDidChange((c) => events.push(c.sessions));
    await catalog.applyChanges([{ path: b.file, kind: 'created' }]);
    expect(catalog.sessionsOfItem('shop/SHOP-1-x').map((s) => s.title)).toEqual(['Second', 'First']);
    expect(events).toEqual([{ added: [pathKey(b.file)], changed: [], removed: [] }]);

    // Moved to the Inbox: deleted here, created there.
    const w = new SessionFileWriter(sessions, deps, a.file);
    const moved = await w.moveTo(inboxSessionsDir(root), doc('First'));
    await catalog.applyChanges([
      { path: moved.previous!, kind: 'deleted' },
      { path: moved.file, kind: 'created' },
    ]);
    expect(catalog.sessionsOfItem('shop/SHOP-1-x').map((s) => s.title)).toEqual(['Second']);
    expect(
      catalog
        .inboxSessions()
        .map((s) => s.title)
        .sort(),
    ).toEqual(['First', 'Quick chat']);

    // The item folder disappears: its sessions go with it.
    await fs.rm(itemDir, { recursive: true });
    await catalog.applyChanges([{ path: itemDir, kind: 'deleted' }]);
    expect(catalog.sessionsOfItem('shop/SHOP-1-x')).toEqual([]);
    expect(catalog.allSessions()).toHaveLength(2);
    catalog.dispose();
  });

  it('serializes what it lists (smoke check of the writer output)', () => {
    expect(serializeSessionFile(doc())).toContain('<!-- agentdesk:turn {"n":2,"kind":"assistant"} -->');
  });
});
