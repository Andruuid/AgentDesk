import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nodeAtomicFs, type AtomicFs } from './atomicWrite';
import { Catalog } from './catalog';
import { createItem, readItemEntry } from './itemRepo';
import {
  createLabel,
  dedupe,
  deleteLabel,
  itemsWithLabel,
  labelColor,
  recolorLabel,
  renameInList,
  renameLabel,
  setItemLabels,
  unknownLabels,
  validateLabelName,
} from './labelRepo';
import { SharedLock } from './sharedLock';
import { readVaultConfig } from './vaultConfig';
import { VaultWriteError, type VaultWriteDeps } from './vaultWriter';
import { WriteLock } from './writeLock';

let tmp: string;
let root: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-labels-'));
  root = path.join(tmp, 'vault');
  await fs.mkdir(path.join(root, 'projects', 'shop'), { recursive: true });
  await fs.writeFile(path.join(root, 'projects', 'shop', 'project.md'), '---\nname: Shop\n---\n');
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

function deps(atomicFs?: AtomicFs): VaultWriteDeps {
  const writeLock = new WriteLock();
  writeLock.unlock();
  return {
    writeLock,
    vaultLock: new SharedLock(path.join(tmp, 'vault.lock'), { pollMs: 2 }),
    atomic: atomicFs ? { fs: atomicFs, retryDelaysMs: [] } : undefined,
  };
}

const labelsOf = async (): Promise<unknown> => (await readVaultConfig(root)).config?.labels;

async function newItem(key: string, labels: string[] = [], body = 'My notes\n'): Promise<string> {
  const c = await createItem(root, 'shop', { key, title: `Item ${key}`, phase: 'New', labels, body }, deps());
  return c.file;
}

async function catalogItems(): Promise<Catalog> {
  const catalog = new Catalog();
  await catalog.load(root);
  return catalog;
}

describe('label names and lists', () => {
  it('validates names', () => {
    expect(validateLabelName('  ')).toBeDefined();
    expect(validateLabelName('a,b')).toBeDefined();
    expect(validateLabelName('x'.repeat(41))).toBeDefined();
    expect(validateLabelName(' backend ')).toBeUndefined();
  });

  it('renames and dedupes case-insensitively', () => {
    expect(renameInList(['Backend', 'ui', 'api'], 'backend', 'api')).toEqual(['api', 'ui']);
    expect(dedupe(['a', 'A', '', 'b'])).toEqual(['a', 'b']);
  });

  it('gives unknown labels and unknown colors a neutral color (AC5)', () => {
    const labels = [{ name: 'backend', color: 'orange' }, { name: 'odd', color: 'chartreuse' }, { name: 'plain' }];
    expect(labelColor(labels, 'BACKEND')).toBe('orange');
    expect(labelColor(labels, 'odd')).toBeUndefined();
    expect(labelColor(labels, 'plain')).toBeUndefined();
    expect(labelColor(labels, 'nobody-knows')).toBeUndefined();
  });
});

describe('labels in agentdesk.json and item.md', () => {
  it('creates a label inline and assigns it (AC1)', async () => {
    const file = await newItem('SHOP-482');
    const label = await createLabel(root, ' backend ', 'orange', deps());
    expect(label).toEqual({ name: 'backend', color: 'orange' });
    await setItemLabels(file, ['backend'], deps());
    expect(await labelsOf()).toEqual([{ name: 'backend', color: 'orange' }]);
    const text = await fs.readFile(file, 'utf8');
    expect(text).toMatch(/labels:\n {2}- backend\n/);
    expect(text.endsWith('---\nMy notes\n')).toBe(true);

    const catalog = await catalogItems();
    expect(catalog.labels()).toEqual([{ name: 'backend', color: 'orange' }]);
    expect(itemsWithLabel(catalog.allItems(), 'Backend').map((i) => i.key)).toEqual(['SHOP-482']);
    catalog.dispose();
  });

  it('does not duplicate a label created twice and rejects unknown colors', async () => {
    await createLabel(root, 'backend', 'orange', deps());
    expect(await createLabel(root, 'BACKEND', 'blue', deps())).toEqual({ name: 'backend', color: 'orange' });
    expect(await labelsOf()).toHaveLength(1);
    await expect(createLabel(root, 'x', 'chartreuse', deps())).rejects.toBeInstanceOf(VaultWriteError);
    await recolorLabel(root, 'Backend', 'teal', deps());
    expect(await labelsOf()).toEqual([{ name: 'backend', color: 'teal' }]);
  });

  it('renames a label on every item and in agentdesk.json (AC2)', async () => {
    await createLabel(root, 'backend', 'orange', deps());
    await createLabel(root, 'ui', 'blue', deps());
    const files = [
      await newItem('A-1', ['backend']),
      await newItem('A-2', ['ui', 'backend']),
      await newItem('A-3', ['Backend']),
    ];
    const other = await newItem('A-4', ['ui']);
    const before = await fs.readFile(other, 'utf8');
    const catalog = await catalogItems();
    const result = await renameLabel(root, 'backend', 'api', itemsWithLabel(catalog.allItems(), 'backend'), deps());
    catalog.dispose();

    expect(result.failed).toEqual([]);
    expect(result.updated).toHaveLength(3);
    expect(result.configDone).toBe(true);
    expect(await labelsOf()).toEqual([
      { name: 'api', color: 'orange' },
      { name: 'ui', color: 'blue' },
    ]);
    for (const f of files) {
      const e = await readItemEntry(root, 'shop', path.basename(path.dirname(f)));
      expect(e?.item?.labels).toContain('api');
      expect(e?.item?.labels.map((l) => l.toLowerCase())).not.toContain('backend');
    }
    expect(await fs.readFile(other, 'utf8')).toBe(before);
  });

  it('renaming onto an existing label merges into it', async () => {
    await createLabel(root, 'backend', 'orange', deps());
    await createLabel(root, 'api', 'green', deps());
    const file = await newItem('A-1', ['api', 'backend']);
    const catalog = await catalogItems();
    await renameLabel(root, 'backend', 'api', itemsWithLabel(catalog.allItems(), 'backend'), deps());
    catalog.dispose();
    expect(await labelsOf()).toEqual([{ name: 'api', color: 'green' }]);
    expect((await fs.readFile(file, 'utf8')).match(/- api/g)).toHaveLength(1);
  });

  it('deletes a label everywhere (AC3)', async () => {
    await createLabel(root, 'backend', 'orange', deps());
    await createLabel(root, 'ui', undefined, deps());
    const a = await newItem('A-1', ['backend', 'ui']);
    const b = await newItem('A-2', ['backend']);
    const catalog = await catalogItems();
    const r = await deleteLabel(root, 'backend', itemsWithLabel(catalog.allItems(), 'backend'), deps());
    catalog.dispose();
    expect(r).toMatchObject({ failed: [], configDone: true });
    expect(await labelsOf()).toEqual([{ name: 'ui' }]);
    expect(await fs.readFile(a, 'utf8')).not.toContain('backend');
    expect(await fs.readFile(b, 'utf8')).toMatch(/labels: \[\]/);
  });

  it('a locked item file fails alone, is named, and a rerun completes the rename (AC4)', async () => {
    await createLabel(root, 'backend', 'orange', deps());
    const files = [
      await newItem('A-1', ['backend']),
      await newItem('A-2', ['backend']),
      await newItem('A-3', ['backend']),
    ];
    const lockedFile = files[1]!;
    const busy: AtomicFs = {
      ...nodeAtomicFs,
      rename: async (from, to) => {
        if (to === lockedFile) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
        return nodeAtomicFs.rename(from, to);
      },
    };
    let catalog = await catalogItems();
    const first = await renameLabel(root, 'backend', 'api', itemsWithLabel(catalog.allItems(), 'backend'), deps(busy));
    catalog.dispose();
    expect(first.failed.map((f) => f.file)).toEqual([lockedFile]);
    expect(first.updated).toHaveLength(2);
    expect(first.configDone).toBe(false);
    // Both names stay until every item is renamed, so nothing turns "unknown".
    expect(await labelsOf()).toEqual([
      { name: 'backend', color: 'orange' },
      { name: 'api', color: 'orange' },
    ]);
    expect(await fs.readFile(lockedFile, 'utf8')).toContain('- backend');

    catalog = await catalogItems();
    const rerun = await renameLabel(root, 'backend', 'api', itemsWithLabel(catalog.allItems(), 'backend'), deps());
    catalog.dispose();
    expect(rerun).toMatchObject({ updated: [expect.stringContaining('A-2')], failed: [], configDone: true });
    expect(await labelsOf()).toEqual([{ name: 'api', color: 'orange' }]);
    for (const f of files) expect(await fs.readFile(f, 'utf8')).toContain('- api');
  });

  it('lists labels used by items but missing from agentdesk.json', async () => {
    await createLabel(root, 'backend', undefined, deps());
    await newItem('A-1', ['backend', 'Legacy']);
    await newItem('A-2', ['legacy', 'zzz']);
    const catalog = await catalogItems();
    expect(unknownLabels(catalog.labels(), catalog.allItems())).toEqual(['Legacy', 'zzz']);
    catalog.dispose();
  });
});
