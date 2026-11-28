import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ArchiveMoveError,
  RestoreParentError,
  archive,
  findLiveSession,
  restore,
  type MoveResult,
} from './archiveRepo';
import { Catalog, planChanges } from './catalog';
import { createItem } from './itemRepo';
import { SharedLock } from './sharedLock';
import type { VaultWriteDeps } from './vaultWriter';
import { WriteLock } from './writeLock';

let tmp: string;
let root: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-archive-'));
  root = path.join(tmp, 'vault');
  await fs.mkdir(path.join(root, 'projects', 'shop'), { recursive: true });
  await fs.writeFile(path.join(root, 'projects', 'shop', 'project.md'), '---\nname: Shop\n---\nShop notes\n');
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

/** One window: its own write lock and its own SharedLock instance on the shared lock file. */
function deps(): VaultWriteDeps {
  const writeLock = new WriteLock();
  writeLock.unlock();
  return { writeLock, vaultLock: new SharedLock(path.join(tmp, 'runtime', 'vault.lock'), { pollMs: 2 }) };
}

const fast = { retryDelaysMs: [1, 1], sleep: () => Promise.resolve() };
const ITEM_BODY = 'My notes\r\nline 2\r\n';

async function makeItem(key: string, title: string): Promise<{ folder: string; dir: string }> {
  const d = deps();
  const created = await createItem(root, 'shop', { key, title, phase: 'Done', body: ITEM_BODY }, d);
  await fs.writeFile(path.join(created.dir, 'context', 'ticket.md'), 'ticket');
  return created;
}

async function makeSession(
  dir: string,
  name: string,
  id: string,
  workItem?: string,
  archived = false,
): Promise<string> {
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  const fm = [
    `id: ${id}`,
    `title: Session ${id}`,
    'titleSource: auto',
    ...(workItem ? [`workItem: ${workItem}`] : []),
    'provider: copilot',
    'status: idle',
    'created: 2026-11-28T09:15:00.000Z',
    'updated: 2026-11-28T09:20:00.000Z',
    `archived: ${archived}`,
    'filesTouched: []',
  ];
  await fs.writeFile(file, `---\n${fm.join('\n')}\n---\n\n# Session ${id}\n\nbody ${id}\n`);
  return file;
}

const exists = (p: string): Promise<boolean> =>
  fs.stat(p).then(
    () => true,
    () => false,
  );
const read = (p: string): Promise<string> => fs.readFile(p, 'utf8');

async function loadCatalog(): Promise<Catalog> {
  const c = new Catalog();
  await c.load(root);
  return c;
}

describe('archive / restore a work item', () => {
  it('moves SHOP-482 under archive/ with archived: true, the catalog flags it, Restore moves it back', async () => {
    const { folder, dir } = await makeItem('SHOP-482', 'Checkout discount codes');
    const session = await makeSession(path.join(dir, 'sessions'), 's1.md', 'one', `shop/${folder}`);
    const catalog = await loadCatalog();
    expect(catalog.item(`shop/${folder}`)?.archived).toBe(false);

    const result = await archive(root, { kind: 'item', projectSlug: 'shop', folder }, deps());
    const archivedDir = path.join(root, 'archive', 'projects', 'shop', 'items', folder);
    expect(result.to).toBe(archivedDir);
    expect(await exists(dir)).toBe(false);
    const text = await read(path.join(archivedDir, 'item.md'));
    expect(text).toMatch(/archived: true/);
    expect(text.endsWith(`---\n${ITEM_BODY}`) || text.endsWith(`---\r\n${ITEM_BODY}`)).toBe(true);
    expect(await read(path.join(archivedDir, 'context', 'ticket.md'))).toBe('ticket');

    // The watcher's view (incremental) and a full reload agree.
    await catalog.applyChanges([
      { path: result.from, kind: 'deleted' },
      { path: result.to, kind: 'created' },
    ]);
    const fresh = await loadCatalog();
    for (const c of [catalog, fresh]) {
      const entry = c.item(`shop/${folder}`);
      expect(entry?.archived).toBe(true);
      expect(entry?.dir).toBe(archivedDir);
      const sessions = c.sessionsOfItem(`shop/${folder}`);
      expect(sessions.map((s) => [s.id, s.archived])).toEqual([['one', true]]);
      expect(c.itemsOf('shop').filter((i) => !i.archived)).toEqual([]);
    }

    const back = await restore(root, result.target, deps());
    expect(back.to).toBe(dir);
    expect(await read(path.join(dir, 'item.md'))).toMatch(/archived: false/);
    expect(await exists(session)).toBe(true);
    await catalog.applyChanges([
      { path: back.from, kind: 'deleted' },
      { path: back.to, kind: 'created' },
    ]);
    expect(catalog.item(`shop/${folder}`)).toMatchObject({ archived: false, dir });
    expect(catalog.sessionsOfItem(`shop/${folder}`).map((s) => [s.id, s.archived])).toEqual([['one', false]]);
  });

  it('restores onto a live folder that already holds item.md as -2', async () => {
    const { folder, dir } = await makeItem('SHOP-1', 'Thing');
    const r = await archive(root, { kind: 'item', projectSlug: 'shop', folder }, deps());
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'item.md'), '---\ntitle: Other\n---\n');
    const back = await restore(root, r.target, deps());
    expect(path.basename(back.to)).toBe(`${folder}-2`);
    expect(back.target).toEqual({ kind: 'item', projectSlug: 'shop', folder: `${folder}-2` });
  });

  it('createItem never reuses the folder name of an archived item', async () => {
    const { folder } = await makeItem('SHOP-1', 'Thing');
    await archive(root, { kind: 'item', projectSlug: 'shop', folder }, deps());
    const again = await makeItem('SHOP-1', 'Thing');
    expect(again.folder).toBe(`${folder}-2`);
  });
});

describe('planChanges under archive/', () => {
  it('plans archive/ like the live layout, apart from it', () => {
    const plan = planChanges(root, [
      { path: path.join(root, 'archive', 'projects', 'shop', 'items', 'X'), kind: 'created' },
    ]);
    expect(plan).not.toBe('ignore');
    if (plan === 'ignore' || plan === 'full') return;
    expect(plan.items.size).toBe(0);
    const sub = plan.archive;
    expect(sub && sub !== 'full' ? [...sub.items] : sub).toEqual(['shop/X']);
    const top = planChanges(root, [{ path: path.join(root, 'archive'), kind: 'created' }]);
    expect(top !== 'ignore' && top !== 'full' ? top.archive : top).toBe('full');
    expect(planChanges(root, [{ path: path.join(root, 'archive', 'agentdesk.json'), kind: 'changed' }])).toBe('ignore');
  });

  it('a whole archive folder appearing is picked up incrementally', async () => {
    const { folder } = await makeItem('SHOP-1', 'One');
    const catalog = await loadCatalog();
    const r = await archive(root, { kind: 'item', projectSlug: 'shop', folder }, deps());
    await catalog.applyChanges([
      { path: path.join(root, 'archive'), kind: 'created' },
      { path: r.from, kind: 'deleted' },
    ]);
    expect(catalog.item(`shop/${folder}`)?.archived).toBe(true);
  });
});

describe('sessions', () => {
  it('an archived session keeps its workItem; restoring into an archived item asks for the item first', async () => {
    const { folder, dir } = await makeItem('SHOP-482', 'Checkout');
    const id = `shop/${folder}`;
    const file = await makeSession(path.join(dir, 'sessions'), 's1.md', 'one', id);
    const s = await archive(root, { kind: 'session', file }, deps());
    expect(s.to).toBe(path.join(root, 'archive', 'projects', 'shop', 'items', folder, 'sessions', 's1.md'));
    const text = await read(s.to);
    expect(text).toMatch(`workItem: ${id}`);
    expect(text).toMatch(/archived: true/);
    expect(text).toMatch(/body one\n$/);
    const catalog = await loadCatalog();
    expect(catalog.sessionById('one')).toMatchObject({ itemId: id, archived: true });
    expect(catalog.item(id)?.archived).toBe(false); // the item itself stays live

    // Then the item is archived too; restoring the session needs it back first.
    await archive(root, { kind: 'item', projectSlug: 'shop', folder }, deps());
    const err = await restore(root, s.target, deps()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RestoreParentError);
    expect((err as RestoreParentError).parent).toEqual({ kind: 'item', projectSlug: 'shop', folder });

    // Restoring the item leaves the session archived on its own in the archive.
    await restore(root, { kind: 'item', projectSlug: 'shop', folder }, deps());
    expect(await exists(path.join(dir, 'item.md'))).toBe(true);
    expect(await exists(s.to)).toBe(true);
    expect(await exists(path.join(dir, 'sessions', 's1.md'))).toBe(false);
    const back = await restore(root, s.target, deps());
    expect(back.to).toBe(file);
    expect(await read(file)).toMatch(/archived: false/);
  });

  it('archives and restores an Inbox session; a taken name gets -2', async () => {
    const inbox = path.join(root, 'inbox', 'sessions');
    const file = await makeSession(inbox, 'a.md', 'a');
    await makeSession(path.join(root, 'archive', 'inbox', 'sessions'), 'a.md', 'old', undefined, true);
    const r = await archive(root, { kind: 'session', file }, deps());
    expect(path.basename(r.to)).toBe('a-2.md');
    const catalog = await loadCatalog();
    expect(
      catalog
        .inboxSessions()
        .map((x) => [x.id, x.archived])
        .sort(),
    ).toEqual([
      ['a', true],
      ['old', true],
    ]);
    const back = await restore(root, r.target, deps());
    expect(back.to).toBe(path.join(inbox, 'a-2.md')); // keeps the name it got in the archive
  });
});

describe('projects', () => {
  it('merges into an archive folder with items archived before; restore leaves those in the archive', async () => {
    const one = await makeItem('SHOP-1', 'One');
    const two = await makeItem('SHOP-2', 'Two');
    await archive(root, { kind: 'item', projectSlug: 'shop', folder: one.folder }, deps());
    const r = await archive(root, { kind: 'project', slug: 'shop' }, deps());
    const aproj = path.join(root, 'archive', 'projects', 'shop');
    expect(r.to).toBe(aproj);
    expect(await exists(path.join(root, 'projects', 'shop'))).toBe(false);
    expect(await read(path.join(aproj, 'project.md'))).toMatch(/archived: true\n---\nShop notes\n$/);
    expect(await exists(path.join(aproj, 'items', two.folder, 'item.md'))).toBe(true);

    const catalog = await loadCatalog();
    expect(catalog.projects()).toEqual([]);
    expect(catalog.archivedProjects().map((p) => p.slug)).toEqual(['shop']);
    expect(catalog.itemsOf('shop').map((i) => [i.folder, i.archived])).toEqual([
      [one.folder, true],
      [two.folder, true],
    ]);

    await restore(root, { kind: 'project', slug: 'shop' }, deps());
    expect(await exists(path.join(root, 'projects', 'shop', 'items', two.folder, 'item.md'))).toBe(true);
    expect(await exists(path.join(aproj, 'items', one.folder, 'item.md'))).toBe(true); // archived on its own
    expect(await exists(path.join(aproj, 'project.md'))).toBe(false);
    const after = await loadCatalog();
    expect(after.projects().map((p) => p.slug)).toEqual(['shop']);
    expect(after.archivedProjects()).toEqual([]);
    expect(after.itemsOf('shop').map((i) => [i.folder, i.archived])).toEqual([
      [one.folder, true],
      [two.folder, false],
    ]);
  });

  it('restoring an item of an archived project asks for the project first', async () => {
    const one = await makeItem('SHOP-1', 'One');
    await archive(root, { kind: 'project', slug: 'shop' }, deps());
    const err = await restore(root, { kind: 'item', projectSlug: 'shop', folder: one.folder }, deps()).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(RestoreParentError);
    expect((err as RestoreParentError).parent).toEqual({ kind: 'project', slug: 'shop' });
  });

  it('refuses a project (or item) with a live session', () => {
    const sessions = [{ id: 's1', itemId: 'shop/SHOP-1-one' }];
    const live = [{ sessionId: 's1', folder: 'other-window' }];
    expect(findLiveSession({ kind: 'project', slug: 'shop' }, live, sessions)?.sessionId).toBe('s1');
    expect(findLiveSession({ kind: 'item', id: 'shop/SHOP-1-one' }, live, sessions)).toBeDefined();
    expect(findLiveSession({ kind: 'item', id: 'shop/SHOP-2-two' }, live, sessions)).toBeUndefined();
    expect(findLiveSession({ kind: 'project', slug: 'sho' }, live, sessions)).toBeUndefined();
    // A live session not saved yet reports its work item itself.
    expect(
      findLiveSession({ kind: 'project', slug: 'shop' }, [{ sessionId: 'new', workItem: 'shop/x' }], []),
    ).toBeDefined();
    expect(findLiveSession({ kind: 'session', id: 's1' }, live, sessions)).toBeDefined();
  });
});

describe('locked files (Windows open handles)', () => {
  it('moves nothing and names the locked file when a file inside stays busy', async () => {
    const { folder, dir } = await makeItem('SHOP-482', 'Checkout');
    await makeSession(path.join(dir, 'sessions'), 'a.md', 'a', `shop/${folder}`);
    const locked = await makeSession(path.join(dir, 'sessions'), 'b.md', 'b', `shop/${folder}`);
    const before = await snapshot(dir);
    const busy = (p: string): boolean => p === dir || p === locked || p === path.join(dir, 'sessions');
    let calls = 0;
    const rename = async (from: string, to: string): Promise<void> => {
      calls++;
      if (busy(from))
        throw Object.assign(new Error(`EBUSY: resource busy or locked, rename '${from}'`), { code: 'EBUSY' });
      await fs.rename(from, to);
    };
    const err = await archive(root, { kind: 'item', projectSlug: 'shop', folder }, deps(), { ...fast, rename }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ArchiveMoveError);
    expect((err as ArchiveMoveError).lockedPath).toBe(locked);
    expect((err as Error).message).toContain(locked);
    expect(calls).toBeGreaterThan(3); // retried, then moved entry by entry, then undone
    expect(await snapshot(dir)).toEqual(before);
    expect(await exists(path.join(root, 'archive', 'projects', 'shop', 'items', folder))).toBe(false);
  });

  it('a folder whose rename fails but whose files are free is moved entry by entry', async () => {
    const { folder, dir } = await makeItem('SHOP-482', 'Checkout');
    const rename = async (from: string, to: string): Promise<void> => {
      if (from === dir) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      await fs.rename(from, to);
    };
    const r = await archive(root, { kind: 'item', projectSlug: 'shop', folder }, deps(), { ...fast, rename });
    expect(await read(path.join(r.to, 'context', 'ticket.md'))).toBe('ticket');
    expect(await exists(dir)).toBe(false);
  });
});

describe('two windows', () => {
  it('both archive the same item: the moves run one after the other, the second finds it gone', async () => {
    const { folder } = await makeItem('SHOP-482', 'Checkout');
    const target = { kind: 'item', projectSlug: 'shop', folder } as const;
    const results = await Promise.allSettled([archive(root, target, deps()), archive(root, target, deps())]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(String(rejected.reason)).toMatch(/does not exist/);
    expect(await exists(path.join(root, 'archive', 'projects', 'shop', 'items', folder, 'item.md'))).toBe(true);
  });

  it('Undo restores a batch archived under one lock', async () => {
    const a = await makeItem('SHOP-1', 'One');
    const b = await makeItem('SHOP-2', 'Two');
    const d = deps();
    const batch: MoveResult[] = await d.vaultLock.withLock(async () => [
      await archive(root, { kind: 'item', projectSlug: 'shop', folder: a.folder }, d, { locked: true }),
      await archive(root, { kind: 'item', projectSlug: 'shop', folder: b.folder }, d, { locked: true }),
    ]);
    await d.vaultLock.withLock(async () => {
      for (const r of batch) await restore(root, r.target, d, { locked: true });
    });
    expect(await exists(path.join(a.dir, 'item.md'))).toBe(true);
    expect(await exists(path.join(b.dir, 'item.md'))).toBe(true);
  });
});

async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (d: string): Promise<void> => {
    for (const e of await fs.readdir(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        out[path.relative(dir, p) + '/'] = '';
        await walk(p);
      } else out[path.relative(dir, p)] = await read(p);
    }
  };
  await walk(dir);
  return out;
}
