import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createItem,
  listItems,
  parseItemFile,
  patchItemText,
  readItemEntry,
  renameItem,
  setItemPhase,
} from './itemRepo';
import { SharedLock } from './sharedLock';
import { isWindowsReserved, itemFolderName, uniqueName } from './slug';
import { VaultWriteError, type VaultWriteDeps } from './vaultWriter';
import { VaultLockedError, WriteLock } from './writeLock';

let tmp: string;
let root: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-items-'));
  root = path.join(tmp, 'vault');
  await fs.mkdir(path.join(root, 'projects', 'shop'), { recursive: true });
  await fs.writeFile(path.join(root, 'projects', 'shop', 'project.md'), '---\nname: Shop\n---\n');
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

function deps(locked = false): VaultWriteDeps {
  const writeLock = new WriteLock();
  if (!locked) writeLock.unlock();
  return { writeLock, vaultLock: new SharedLock(path.join(tmp, 'vault.lock'), { pollMs: 2 }) };
}

const T0 = new Date('2026-11-28T09:15:00.000Z');
const T1 = new Date('2026-11-29T10:00:00.000Z');
const SHOP_482 = { key: 'SHOP-482', title: 'Checkout discount codes', phase: 'New' };

describe('item folder names', () => {
  it('builds KEY-title-slug', () => {
    expect(itemFolderName('SHOP-482', 'Checkout discount codes')).toBe('SHOP-482-checkout-discount-codes');
    expect(itemFolderName(undefined, 'Just a title')).toBe('just-a-title');
    expect(itemFolderName('SHOP-1', '')).toBe('SHOP-1');
  });

  it('strips characters Windows forbids and avoids reserved names', () => {
    const name = itemFolderName('A:B?', 'What? <is> *this* | "x": y.');
    expect(name).toBe('A-B-what-is-this-x-y');
    expect(name).not.toMatch(/[<>:"/\\|?*]/);
    for (const [key, title] of [
      ['CON', ''],
      [undefined, 'con'],
      [undefined, 'LPT1'],
      ['nul', ''],
    ] as const) {
      const n = itemFolderName(key, title);
      expect(isWindowsReserved(n), n).toBe(false);
      expect(n).not.toMatch(/[ .]$/);
    }
    expect(isWindowsReserved('con.txt')).toBe(true);
    expect(itemFolderName(undefined, '***')).toBe('');
  });

  it('stays within 60 characters, suffix included', () => {
    const long = itemFolderName('SHOP-482', 'word '.repeat(40));
    expect(long.length).toBeLessThanOrEqual(60);
    expect(long.startsWith('SHOP-482-word-')).toBe(true);
    const suffixed = uniqueName(long, [long]);
    expect(suffixed.length).toBeLessThanOrEqual(60);
    expect(suffixed.endsWith('-2')).toBe(true);
  });

  it('resolves collisions case-insensitively with -2, -3', () => {
    expect(uniqueName('shop-1-x', [])).toBe('shop-1-x');
    expect(uniqueName('shop-1-x', ['SHOP-1-X'])).toBe('shop-1-x-2');
    expect(uniqueName('a', ['a', 'a-2'])).toBe('a-3');
  });
});

describe('createItem', () => {
  it('creates item.md (phase New), context/ and sessions/', async () => {
    const created = await createItem(root, 'shop', SHOP_482, deps(), T0);
    expect(created.folder).toBe('SHOP-482-checkout-discount-codes');
    expect(created.id).toBe('shop/SHOP-482-checkout-discount-codes');
    expect((await fs.stat(path.join(created.dir, 'context'))).isDirectory()).toBe(true);
    expect((await fs.stat(path.join(created.dir, 'sessions'))).isDirectory()).toBe(true);
    const text = await fs.readFile(created.file, 'utf8');
    expect(text).toBe(
      [
        '---',
        'key: SHOP-482',
        'title: Checkout discount codes',
        'phase: New',
        'phaseChangedAt: 2026-11-28T09:15:00.000Z',
        'labels: []',
        'pinned: []',
        'created: 2026-11-28T09:15:00.000Z',
        'updated: 2026-11-28T09:15:00.000Z',
        'archived: false',
        '---',
        '',
      ].join('\n'),
    );
    const entry = await readItemEntry(root, 'shop', created.folder);
    expect(entry).toMatchObject({ key: 'SHOP-482', title: 'Checkout discount codes', phase: 'New', archived: false });
  });

  it('a colliding folder gets -2', async () => {
    const a = await createItem(root, 'shop', SHOP_482, deps(), T0);
    const b = await createItem(root, 'shop', { ...SHOP_482, title: 'Checkout  discount codes!' }, deps(), T0);
    expect(b.folder).toBe(`${a.folder}-2`);
    expect((await listItems(root, 'shop')).map((i) => i.folder).sort()).toEqual([a.folder, b.folder]);
  });

  it('writes branch, worktree and a body for S-28', async () => {
    const c = await createItem(
      root,
      'shop',
      { ...SHOP_482, branch: 'feature/SHOP-482-x', worktree: 'C:\\wt\\shop\\SHOP-482', body: 'Notes\r\n' },
      deps(),
      T0,
    );
    const parsed = parseItemFile(await fs.readFile(c.file, 'utf8'));
    expect(parsed.item).toMatchObject({ branch: 'feature/SHOP-482-x', worktree: 'C:\\wt\\shop\\SHOP-482' });
    expect((await fs.readFile(c.file, 'utf8')).endsWith('---\nNotes\r\n')).toBe(true);
  });

  it('refuses a locked vault, an empty title and a missing project', async () => {
    await expect(createItem(root, 'shop', SHOP_482, deps(true))).rejects.toBeInstanceOf(VaultLockedError);
    await expect(createItem(root, 'shop', { ...SHOP_482, title: ' ' }, deps())).rejects.toBeInstanceOf(VaultWriteError);
    await expect(createItem(root, 'nope', SHOP_482, deps())).rejects.toBeInstanceOf(VaultWriteError);
    expect(await listItems(root, 'shop')).toEqual([]);
  });
});

describe('updates keep the body byte-for-byte', () => {
  const BODY = 'My notes\r\n\r\n- keep   this  \r\n---\r\nnot front-matter\r\n';
  const FILE =
    '\uFEFF---\r\nkey: SHOP-482\r\ntitle: Old\r\n# a comment\r\nphase: New\r\ncustom: kept\r\n---\r\n' + BODY;

  async function writeItem(text: string): Promise<string> {
    const dir = path.join(root, 'projects', 'shop', 'items', 'SHOP-482-old');
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, 'item.md');
    await fs.writeFile(file, text, 'utf8');
    return file;
  }

  it('Change Phase writes phase and phaseChangedAt only (plus updated)', async () => {
    const file = await writeItem(FILE);
    await setItemPhase(file, 'Implementation', deps(), T1);
    const text = await fs.readFile(file, 'utf8');
    expect(text.endsWith(`---\r\n${BODY}`)).toBe(true);
    expect(text.startsWith('\uFEFF---\r\n')).toBe(true);
    expect(text).toContain('# a comment');
    const item = parseItemFile(text).item!;
    expect(item).toMatchObject({
      key: 'SHOP-482',
      title: 'Old',
      phase: 'Implementation',
      phaseChangedAt: T1.toISOString(),
      updated: T1.toISOString(),
      custom: 'kept',
    });
  });

  it('Rename changes only the title; the folder stays', async () => {
    const file = await writeItem(FILE);
    await renameItem(file, '  New title: with colon ', deps(), T1);
    const text = await fs.readFile(file, 'utf8');
    expect(text.endsWith(`---\r\n${BODY}`)).toBe(true);
    const item = parseItemFile(text).item!;
    expect(item.title).toBe('New title: with colon');
    expect(item.phase).toBe('New');
    expect(item.phaseChangedAt).toBeUndefined();
    expect(await fs.readdir(path.join(root, 'projects', 'shop', 'items'))).toEqual(['SHOP-482-old']);
  });

  it('never overwrites front-matter with invalid YAML', async () => {
    const bad = '---\ntitle: [unclosed\n---\nbody\n';
    const file = await writeItem(bad);
    await expect(setItemPhase(file, 'Review', deps())).rejects.toBeInstanceOf(VaultWriteError);
    expect(await fs.readFile(file, 'utf8')).toBe(bad);
  });

  it('adds front-matter to a file that has none, keeping the text as body', () => {
    expect(patchItemText('just notes\n', { title: 'T' })).toBe('---\ntitle: T\n---\njust notes\n');
  });
});

describe('reading', () => {
  it('keeps a hand-edited unknown phase and tolerates invalid files', async () => {
    const items = path.join(root, 'projects', 'shop', 'items');
    await fs.mkdir(path.join(items, 'A-1'), { recursive: true });
    await fs.mkdir(path.join(items, 'B-2'), { recursive: true });
    await fs.mkdir(path.join(items, 'no-file'), { recursive: true });
    await fs.writeFile(path.join(items, 'A-1', 'item.md'), '---\r\nkey: A-1\r\ntitle: QA item\r\nphase: QA\r\n---\r\n');
    await fs.writeFile(path.join(items, 'B-2', 'item.md'), '---\ntitle: [oops\n---\n');
    const list = await listItems(root, 'shop');
    expect(list.map((i) => [i.folder, i.phase, i.title, !!i.warning])).toEqual([
      ['A-1', 'QA', 'QA item', false],
      ['B-2', undefined, 'B-2', true],
    ]);
  });
});
