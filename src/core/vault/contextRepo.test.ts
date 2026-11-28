import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addContextBytes,
  addContextFile,
  contextSourceSizes,
  LARGE_CONTEXT_FILE_BYTES,
  safeFileName,
  uniqueFileName,
} from './contextRepo';
import { createItem, setItemPin, readItemEntry } from './itemRepo';
import { SharedLock } from './sharedLock';
import { VaultWriteError, type VaultWriteDeps } from './vaultWriter';
import { VaultLockedError, WriteLock } from './writeLock';

let tmp: string;
let root: string;
let itemDir: string;
let src: string;

function deps(locked = false): VaultWriteDeps & { writeLock: WriteLock } {
  const writeLock = new WriteLock();
  if (!locked) writeLock.unlock();
  return { writeLock, vaultLock: new SharedLock(path.join(tmp, 'vault.lock'), { pollMs: 2 }) };
}

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-context-'));
  root = path.join(tmp, 'vault');
  await fs.mkdir(path.join(root, 'projects', 'shop'), { recursive: true });
  await fs.writeFile(path.join(root, 'projects', 'shop', 'project.md'), '---\nname: Shop\n---\n');
  itemDir = (await createItem(root, 'shop', { key: 'SHOP-482', title: 'Checkout', phase: 'New' }, deps())).dir;
  src = path.join(tmp, 'src');
  await fs.mkdir(src);
  await fs.writeFile(path.join(src, 'spec.pdf'), Buffer.from([0x25, 0x50, 0x44, 0x46, 0, 1, 2]));
  await fs.writeFile(path.join(src, 'notes.txt'), 'hello');
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

const listing = async (): Promise<string[]> => (await fs.readdir(path.join(itemDir, 'context'))).sort();

describe('addContextFile (S-13 AC1)', () => {
  it('copies picked files into context/ byte for byte', async () => {
    const a = await addContextFile(itemDir, path.join(src, 'spec.pdf'), deps());
    const b = await addContextFile(itemDir, path.join(src, 'notes.txt'), deps());
    expect([a.name, b.name]).toEqual(['spec.pdf', 'notes.txt']);
    expect(await listing()).toEqual(['notes.txt', 'spec.pdf']);
    expect(await fs.readFile(a.file)).toEqual(await fs.readFile(path.join(src, 'spec.pdf')));
  });

  it('gives a duplicate name -2, -3 before the extension (any case)', async () => {
    await addContextFile(itemDir, path.join(src, 'spec.pdf'), deps());
    await fs.writeFile(path.join(src, 'SPEC.pdf'), 'other');
    const second = await addContextFile(itemDir, path.join(src, 'SPEC.pdf'), deps());
    const third = await addContextFile(itemDir, path.join(src, 'spec.pdf'), deps());
    expect(second.name).toBe('SPEC-2.pdf');
    expect(third.name).toBe('spec-3.pdf');
    expect(await fs.readFile(second.file, 'utf8')).toBe('other');
  });

  it('creates context/ when it is missing', async () => {
    await fs.rm(path.join(itemDir, 'context'), { recursive: true });
    await addContextFile(itemDir, path.join(src, 'notes.txt'), deps());
    expect(await listing()).toEqual(['notes.txt']);
  });

  it('reports sizes so the UI can ask before copying files over 50 MB', async () => {
    expect(LARGE_CONTEXT_FILE_BYTES).toBe(50 * 1024 * 1024);
    const sizes = await contextSourceSizes([path.join(src, 'notes.txt'), src, path.join(src, 'gone')]);
    expect(sizes.map((s) => s.size)).toEqual([5, undefined, undefined]);
  });
});

describe('failures leave nothing behind (S-13 AC2)', () => {
  it('writes nothing while the vault is locked', async () => {
    await expect(addContextFile(itemDir, path.join(src, 'notes.txt'), deps(true))).rejects.toBeInstanceOf(
      VaultLockedError,
    );
    expect(await listing()).toEqual([]);
  });

  it('removes the partial file when a chunked copy fails halfway', async () => {
    async function* chunks(): AsyncGenerator<Uint8Array> {
      yield Buffer.from('first half');
      throw new Error('connection lost');
    }
    await expect(addContextBytes(itemDir, 'big.bin', chunks(), deps())).rejects.toThrow('connection lost');
    expect(await listing()).toEqual([]);
  });

  it('removes the partial file when the lock engages during the copy', async () => {
    const d = deps();
    function* chunks(): Generator<Uint8Array> {
      yield Buffer.from('a');
      d.writeLock.lock('inside-work-tree', 'test');
      yield Buffer.from('b');
    }
    await expect(addContextBytes(itemDir, 'x.bin', chunks(), d)).rejects.toBeInstanceOf(VaultLockedError);
    expect(await listing()).toEqual([]);
  });

  it('rejects a source that is not a file', async () => {
    await expect(addContextFile(itemDir, src, deps())).rejects.toBeInstanceOf(VaultWriteError);
    expect(await listing()).toEqual([]);
  });
});

describe('addContextBytes (S-14 reuse)', () => {
  it('writes the chunks in order under a safe, unique name', async () => {
    await addContextFile(itemDir, path.join(src, 'notes.txt'), deps());
    const added = await addContextBytes(itemDir, 'C:\\x\\notes.txt', [Buffer.from('ab'), Buffer.from('cd')], deps());
    expect(added.name).toBe('notes-2.txt');
    expect(await fs.readFile(added.file, 'utf8')).toBe('abcd');
  });
});

describe('names', () => {
  it('makes file names safe on every platform', () => {
    expect(safeFileName('a<b>:c?.txt')).toBe('a_b__c_.txt');
    expect(safeFileName('dir/sub\\report.pdf ')).toBe('report.pdf');
    expect(safeFileName('con.txt')).toBe('_con.txt');
    expect(safeFileName('notes. ')).toBe('notes');
    expect(safeFileName('..')).toBe('');
  });

  it('suffixes before the extension', () => {
    expect(uniqueFileName('a.pdf', ['A.PDF', 'a-2.pdf'])).toBe('a-3.pdf');
    expect(uniqueFileName('a.pdf', ['a.txt'])).toBe('a.pdf');
    expect(uniqueFileName('README', ['readme'])).toBe('README-2');
  });
});

describe('setItemPin', () => {
  const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

  it('appends and removes pins, keeping other entries and the body', async () => {
    const file = path.join(itemDir, 'item.md');
    await fs.appendFile(file, 'My notes\r\n');
    expect(await setItemPin(file, 'vault:context/ticket.md', true, same, deps())).toBe(true);
    expect(await setItemPin(file, 'repo:shop-api/docs/pricing.md', true, same, deps())).toBe(true);
    expect(await setItemPin(file, 'VAULT:context/ticket.md', true, same, deps())).toBe(false);
    let entry = await readItemEntry(root, 'shop', path.basename(itemDir));
    expect(entry?.item?.pinned).toEqual(['vault:context/ticket.md', 'repo:shop-api/docs/pricing.md']);
    expect(await setItemPin(file, 'vault:context/ticket.md', false, same, deps())).toBe(true);
    entry = await readItemEntry(root, 'shop', path.basename(itemDir));
    expect(entry?.item?.pinned).toEqual(['repo:shop-api/docs/pricing.md']);
    expect((await fs.readFile(file, 'utf8')).endsWith('My notes\r\n')).toBe(true);
  });

  it('refuses while locked', async () => {
    await expect(
      setItemPin(path.join(itemDir, 'item.md'), 'vault:context/a', true, same, deps(true)),
    ).rejects.toBeInstanceOf(VaultLockedError);
  });
});
