import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newSessionMeta, serializeSessionFile } from '../session/sessionFile';
import { buildItemFile } from '../vault/itemRepo';
import { FtsStore, INDEX_FILE_NAME } from './ftsStore';
import { classifyPath, counterpartOf, folderMayContain, IndexUpdater } from './indexUpdater';
import { NameIndex } from './nameIndex';
import { searchAll } from './searchQuery';

let dir: string;
let root: string;
let store: FtsStore;
let updater: IndexUpdater;
let now = 0;
const FOLDER = 'SHOP-482-checkout-discount-codes';

const itemDir = (base = root): string => path.join(base, 'projects', 'shop', 'items', FOLDER);
const names = new NameIndex({ minRebuildMs: 0 });
const search = (q: string) => {
  names.refresh(store);
  return searchAll(store, names, q, { now: Date.parse('2026-11-28T00:00:00Z') });
};

async function write(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}

function session(id: string, title: string, text: string, workItem?: string): string {
  const meta = newSessionMeta({ id, provider: 'lm', title, workItem, now: new Date('2026-11-01T10:00:00Z') });
  return serializeSessionFile({ meta, turns: [{ kind: 'assistant', text }] });
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-upd-'));
  root = path.join(dir, 'vault');
  await write(path.join(root, 'projects', 'shop', 'project.md'), '---\nname: Shop Backend\n---\n');
  await write(
    path.join(itemDir(), 'item.md'),
    buildItemFile(
      {
        key: 'SHOP-482',
        title: 'Checkout discount codes',
        phase: 'Implementation',
        labels: ['backend'],
        branch: 'feature/SHOP-482-checkout-discounts',
        body: 'Notes: coupons must not exceed the cart total.\n',
      },
      new Date('2026-11-10T00:00:00Z'),
    ),
  );
  await write(path.join(itemDir(), 'context', 'ticket.md'), 'Rule: no voucher stacking across campaigns.');
  await write(path.join(itemDir(), 'context', 'spec.pdf'), '%PDF-1.4 binary');
  await write(
    path.join(itemDir(), 'sessions', 's1.md'),
    session('s1', 'Discount math', 'banker rounding of cents', 'shop/' + FOLDER),
  );
  await write(path.join(root, 'inbox', 'sessions', 's2.md'), session('s2', 'Inbox chat', 'unrelated musings'));
  await write(path.join(root, 'notes.txt'), 'not indexed');
  store = FtsStore.open(path.join(dir, 'index', INDEX_FILE_NAME), { readOnly: false });
  now = 1_000;
  updater = new IndexUpdater(
    store,
    { log: () => undefined, progress: () => undefined, stopped: () => false, yield: async () => undefined },
    { holdMs: 1_000, now: () => now },
  );
});

afterEach(async () => {
  store.close();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('classifyPath', () => {
  it('knows the indexable vault files, live and archived', () => {
    const r = 'C:\\v';
    const p = (...s: string[]) => path.join(r, ...s);
    expect(classifyPath(r, p('inbox', 'sessions', 'a.md'))).toMatchObject({ kind: 'session', archived: false });
    expect(classifyPath(r, p('archive', 'projects', 's', 'items', 'f', 'item.md'))).toMatchObject({
      kind: 'item',
      archived: true,
      itemId: 's/f',
    });
    expect(classifyPath(r, p('projects', 's', 'items', 'f', 'context', 'sub', 'b.txt'))).toMatchObject({
      kind: 'context',
      name: 'sub/b.txt',
    });
    expect(classifyPath(r, p('projects', 's', 'project.md'))).toMatchObject({ kind: 'project', projectSlug: 's' });
    expect(classifyPath(r, p('agentdesk.json'))).toBeUndefined();
    expect(classifyPath(r, p('projects', 's', 'items', 'f', 'context', '.DS_Store'))).toBeUndefined();
    expect(folderMayContain(r, p('projects', 's', 'items', 'f', 'sessions'))).toBe(true);
    expect(folderMayContain(r, p('.git'))).toBe(false);
    expect(counterpartOf(r, p('projects', 's', 'x.md'))).toBe(p('archive', 'projects', 's', 'x.md'));
    expect(counterpartOf(r, p('archive', 'inbox', 'sessions', 'a.md'))).toBe(p('inbox', 'sessions', 'a.md'));
  });
});

describe('IndexUpdater', () => {
  it('indexes the vault once; an unchanged vault is only stat-ed on the next start (AC1)', async () => {
    const first = await updater.full(root);
    expect(first?.read).toHaveLength(6);
    expect(store.isComplete()).toBe(true);
    const again = await updater.full(root);
    expect(again).toMatchObject({ read: [], moves: [], removed: [], unchanged: 6 });
    // A fresh updater (next window start) loads the manifest from the DB.
    const next = new IndexUpdater(store, { log: () => undefined, progress: () => undefined, stopped: () => false });
    expect((await next.full(root))?.read).toHaveLength(0);
  });

  it('finds items by label and key, and context files by their text, each with its type (AC3)', async () => {
    await updater.full(root);
    expect(search('backend').map((h) => [h.type, h.itemId])).toEqual([['item', 'shop/' + FOLDER]]);
    expect(search('SHOP-482').find((h) => h.type === 'item')?.key).toBe('SHOP-482');
    const ctx = search('voucher stacking');
    expect(ctx.map((h) => [h.type, h.name])).toEqual([['context', 'ticket.md']]);
    expect(ctx[0]?.file).toBe(path.join(itemDir(), 'context', 'ticket.md'));
    expect(search('spec').map((h) => [h.type, h.name])).toEqual([['context', 'spec.pdf']]);
    expect(search('coupons').map((h) => [h.type, h.kind])).toEqual([['item', 'notes']]);
    expect(search('shop backend').some((h) => h.type === 'item')).toBe(true);
  });

  it('typo-tolerant names: "discout" finds the item; name and FTS hits merge (AC4)', async () => {
    await updater.full(root);
    const fuzzy = search('discout');
    expect(fuzzy.find((h) => h.type === 'item')).toMatchObject({ title: 'Checkout discount codes', via: 'name' });
    const both = search('discount');
    const files = both.map((h) => h.file);
    expect(new Set(files).size).toBe(files.length);
    expect(both.find((h) => h.type === 'item')?.via).toBe('both');
    expect(both.find((h) => h.type === 'session')?.title).toBe('Discount math');
  });

  it('re-reads a hand-edited session from a watcher batch (AC2)', async () => {
    await updater.full(root);
    const file = path.join(root, 'inbox', 'sessions', 's2.md');
    await fs.writeFile(file, session('s2', 'Inbox chat', 'now about quaternions'));
    const plan = await updater.changes(root, [{ path: file, kind: 'changed' }]);
    expect(plan?.read.map((f) => f.file)).toEqual([file]);
    expect(search('quaternions').map((h) => h.file)).toEqual([file]);
    expect(search('musings')).toEqual([]);
  });

  it('a folder moved to the archive keeps its rows without re-reading content (AC2)', async () => {
    await updater.full(root);
    const to = itemDir(path.join(root, 'archive'));
    await fs.mkdir(path.dirname(to), { recursive: true });
    await fs.rename(itemDir(), to);
    const plan = await updater.changes(root, [
      { path: itemDir(), kind: 'deleted' },
      { path: to, kind: 'created' },
    ]);
    expect(plan?.read).toEqual([]);
    expect(plan?.moves).toHaveLength(4);
    const hit = search('voucher')[0];
    expect(hit).toMatchObject({ file: path.join(to, 'context', 'ticket.md'), archived: true });
    expect(search('rounding')[0]).toMatchObject({ file: path.join(to, 'sessions', 's1.md'), archived: true });
  });

  it('matches a move split over two batches, and a create reported before the delete', async () => {
    await updater.full(root);
    const to = itemDir(path.join(root, 'archive'));
    await fs.mkdir(path.dirname(to), { recursive: true });
    await fs.rename(itemDir(), to);
    const del = await updater.changes(root, [{ path: itemDir(), kind: 'deleted' }]);
    expect(del?.removed).toHaveLength(4);
    expect(store.count()).toBe(6); // held, not dropped yet
    const add = await updater.changes(root, [{ path: to, kind: 'created' }]);
    expect(add).toMatchObject({ read: [], removed: [] });
    expect(add?.moves).toHaveLength(4);

    // Restore, but only the create is reported.
    await fs.rename(to, itemDir());
    const back = await updater.changes(root, [{ path: itemDir(), kind: 'created' }]);
    expect(back?.read).toEqual([]);
    expect(back?.moves).toHaveLength(4);
    expect(search('voucher')[0]?.archived).toBe(false);
  });

  it('drops rows of deleted files once their hold time is up', async () => {
    await updater.full(root);
    const file = path.join(root, 'inbox', 'sessions', 's2.md');
    await fs.rm(file);
    await updater.changes(root, [{ path: file, kind: 'deleted' }]);
    expect(updater.nextHeldDeadline()).toBe(2_000);
    await updater.flushHeld();
    expect(store.count()).toBe(6);
    now = 2_500;
    await updater.flushHeld();
    expect(store.count()).toBe(5);
    expect(search('musings')).toEqual([]);
    expect(updater.nextHeldDeadline()).toBeUndefined();
  });

  it('re-indexes a project’s items when its name changes', async () => {
    await updater.full(root);
    await fs.writeFile(path.join(root, 'projects', 'shop', 'project.md'), '---\nname: Storefront\n---\n');
    const plan = await updater.changes(root, [
      { path: path.join(root, 'projects', 'shop', 'project.md'), kind: 'changed' },
    ]);
    expect(plan?.read).toHaveLength(1);
    expect(search('storefront').map((h) => h.type)).toEqual(['item']);
  });

  it('a new file in a created folder is read; reset + full re-reads everything (Rebuild)', async () => {
    await updater.full(root);
    const file = path.join(itemDir(), 'context', 'more', 'notes.txt');
    await write(file, 'minimum order value');
    await updater.changes(root, [{ path: path.dirname(file), kind: 'created' }]);
    expect(search('minimum order').map((h) => h.name)).toEqual(['more/notes.txt']);
    updater.reset();
    expect(store.count()).toBe(0);
    expect((await updater.full(root))?.read).toHaveLength(7);
  });
});
