import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Catalog, planChanges, type CatalogChange } from './catalog';

let root: string;
let catalog: Catalog;
let events: CatalogChange[];

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-catalog-'));
  catalog = new Catalog();
  events = [];
  catalog.onDidChange((c) => events.push(c));
});

afterEach(async () => {
  catalog.dispose();
  await fs.rm(root, { recursive: true, force: true });
});

async function writeProject(base: string, slug: string, name: string): Promise<string> {
  const dir = path.join(base, 'projects', slug);
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'project.md');
  await fs.writeFile(file, `---\nname: ${name}\n---\n`, 'utf8');
  return file;
}

const names = (): string[] => catalog.projects().map((p) => p.name);

describe('Catalog', () => {
  it('ready() waits for the first load and lists projects sorted by name', async () => {
    await writeProject(root, 'zeta', 'Zeta');
    await writeProject(root, 'alpha', 'Alpha');
    const ready = catalog.ready();
    void catalog.load(root);
    await ready;
    expect(names()).toEqual(['Alpha', 'Zeta']);
    expect(catalog.vaultExists).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ root, reset: true });
    expect([...(events[0]?.projects?.added ?? [])].sort()).toEqual(['alpha', 'zeta']);
  });

  it('a project folder copied into projects/ appears after one batch', async () => {
    await catalog.load(root);
    events = [];
    await writeProject(root, 'shop', 'Shop Backend');
    await catalog.applyChanges([{ path: path.join(root, 'projects', 'shop'), kind: 'created' }]);
    expect(names()).toEqual(['Shop Backend']);
    expect(events).toEqual([
      { root, reset: false, vaultExistsChanged: false, projects: { added: ['shop'], changed: [], removed: [] } },
    ]);
  });

  it('re-reads only a changed project.md and reports removals', async () => {
    const file = await writeProject(root, 'shop', 'Shop');
    await writeProject(root, 'other', 'Other');
    await catalog.load(root);
    events = [];
    await fs.writeFile(file, '---\nname: Shop Renamed\n---\n', 'utf8');
    await catalog.applyChanges([{ path: file, kind: 'changed' }]);
    expect(catalog.project('shop')?.name).toBe('Shop Renamed');
    expect(events[0]?.projects).toEqual({ added: [], changed: ['shop'], removed: [] });

    await fs.rm(path.join(root, 'projects', 'other'), { recursive: true });
    await catalog.applyChanges([{ path: path.join(root, 'projects', 'other'), kind: 'deleted' }]);
    expect(names()).toEqual(['Shop Renamed']);
    expect(events[1]?.projects).toEqual({ added: [], changed: [], removed: ['other'] });
  });

  it('emits nothing when a save leaves the front-matter unchanged', async () => {
    const file = await writeProject(root, 'shop', 'Shop');
    await catalog.load(root);
    events = [];
    await catalog.applyChanges([{ path: file, kind: 'changed' }]);
    expect(events).toEqual([]);
  });

  it('ignores atomicWrite temp files, deep files and paths outside the vault', () => {
    expect(
      planChanges(root, [
        { path: path.join(root, 'projects', 'shop', '.project.md.agentdesk-tmp-abc123'), kind: 'created' },
        { path: path.join(root, 'projects', 'shop', 'items', 'X-1', 'context', 'ticket.md'), kind: 'changed' },
        { path: path.join(root, 'projects', 'shop', 'items', 'X-1', '.item.md.agentdesk-tmp-abc'), kind: 'created' },
        { path: path.join(os.tmpdir(), 'elsewhere', 'projects', 'x', 'project.md'), kind: 'changed' },
      ]),
    ).toBe('ignore');
    expect(planChanges(root, [{ path: path.join(root, 'agentdesk.json'), kind: 'changed' }])).toMatchObject({
      config: true,
    });
    expect(planChanges(root, [{ path: path.join(root, 'projects'), kind: 'deleted' }])).toBe('full');
    expect(planChanges(root, [{ path: root, kind: 'created' }])).toBe('full');
  });

  it('plans session folders and files (S-19)', () => {
    const item = path.join(root, 'projects', 'shop', 'items', 'X-1');
    const plan = planChanges(root, [
      { path: path.join(item, 'sessions', '2026-11-28-0915-a.md'), kind: 'changed' },
      { path: path.join(item, 'sessions'), kind: 'created' },
      { path: path.join(root, 'inbox', 'sessions', 'b.md'), kind: 'created' },
      { path: path.join(root, 'inbox', 'sessions', '.b.md.agentdesk-tmp-1'), kind: 'created' },
      { path: path.join(item, 'sessions', 'notes.txt'), kind: 'created' },
    ]);
    if (typeof plan === 'string') throw new Error(plan);
    expect([...plan.sessionDirs]).toEqual([{ dir: path.join(item, 'sessions'), itemId: 'shop/X-1' }]);
    expect([...plan.sessionFiles].map((f) => [f.file, f.itemId])).toEqual([
      [path.join(item, 'sessions', '2026-11-28-0915-a.md'), 'shop/X-1'],
      [path.join(root, 'inbox', 'sessions', 'b.md'), undefined],
    ]);
    expect(plan.items.size).toBe(0);
  });

  it('exposes labels of agentdesk.json and re-reads them when the file changes', async () => {
    const config = path.join(root, 'agentdesk.json');
    await fs.writeFile(config, JSON.stringify({ labels: [{ name: 'backend', color: 'orange' }] }));
    await catalog.load(root);
    expect(catalog.labels()).toEqual([{ name: 'backend', color: 'orange' }]);
    events = [];
    await fs.writeFile(config, JSON.stringify({ labels: [{ name: 'api', color: 'orange' }] }));
    await catalog.applyChanges([{ path: config, kind: 'changed' }]);
    expect(catalog.labels()).toEqual([{ name: 'api', color: 'orange' }]);
    expect(events).toEqual([{ root, reset: false, vaultExistsChanged: false, labels: true }]);
    // An invalid hand edit keeps the last good list.
    await fs.writeFile(config, '{ nope');
    await catalog.applyChanges([{ path: config, kind: 'changed' }]);
    expect(catalog.labels()).toEqual([{ name: 'api', color: 'orange' }]);
  });

  it('a temp file batch never adds a project', async () => {
    await catalog.load(root);
    events = [];
    const dir = path.join(root, 'projects', 'shop');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, '.project.md.agentdesk-tmp-abc123'), '---\nname: Tmp\n---\n');
    await catalog.applyChanges([{ path: path.join(dir, '.project.md.agentdesk-tmp-abc123'), kind: 'created' }]);
    expect(names()).toEqual([]);
    expect(events).toEqual([]);
  });

  it('loading a new root resets the catalog and skips stale batches', async () => {
    await writeProject(root, 'old', 'Old');
    await catalog.load(root);
    const other = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-catalog2-'));
    try {
      await writeProject(other, 'new', 'New');
      events = [];
      const stale = catalog.applyChanges([{ path: path.join(root, 'projects', 'old'), kind: 'changed' }]);
      await Promise.all([stale, catalog.load(other)]);
      expect(catalog.root).toBe(other);
      expect(names()).toEqual(['New']);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ root: other, reset: true, projects: { added: ['new'], removed: ['old'] } });
    } finally {
      await fs.rm(other, { recursive: true, force: true });
    }
  });

  it('a missing vault is empty and reloads in full once it appears', async () => {
    const missing = path.join(root, 'vault');
    await catalog.load(missing);
    expect(catalog.vaultExists).toBe(false);
    await writeProject(missing, 'shop', 'Shop');
    events = [];
    await catalog.applyChanges([{ path: path.join(missing, 'projects', 'shop', 'project.md'), kind: 'created' }]);
    expect(catalog.vaultExists).toBe(true);
    expect(names()).toEqual(['Shop']);
    expect(events[0]).toMatchObject({ vaultExistsChanged: true, reset: false });
  });

  it('loads items with their projects and re-reads only a changed item.md', async () => {
    await writeProject(root, 'shop', 'Shop');
    const a = await writeItem(root, 'shop', 'SHOP-2-b', 'title: B\nkey: SHOP-2\nphase: New');
    await writeItem(root, 'shop', 'SHOP-10-a', 'title: A\nkey: SHOP-10\nphase: New');
    await catalog.load(root);
    expect(catalog.itemsOf('shop').map((i) => i.key)).toEqual(['SHOP-2', 'SHOP-10']);
    expect(events[0]?.items?.added).toHaveLength(2);
    events = [];

    await fs.writeFile(a, '---\ntitle: B\nkey: SHOP-2\nphase: Review\n---\nnotes\n');
    await catalog.applyChanges([{ path: a, kind: 'changed' }]);
    expect(catalog.item('shop/SHOP-2-b')?.phase).toBe('Review');
    expect(events).toEqual([
      { root, reset: false, vaultExistsChanged: false, items: { added: [], changed: ['shop/SHOP-2-b'], removed: [] } },
    ]);
  });

  it('picks up a new item folder and drops a deleted one', async () => {
    await writeProject(root, 'shop', 'Shop');
    await catalog.load(root);
    events = [];
    await writeItem(root, 'shop', 'X-1', 'title: X');
    const dir = path.join(root, 'projects', 'shop', 'items', 'X-1');
    await catalog.applyChanges([
      { path: dir, kind: 'created' },
      { path: path.join(dir, 'context'), kind: 'created' },
    ]);
    expect(catalog.itemsOf('shop').map((i) => i.title)).toEqual(['X']);
    expect(events[0]?.items).toEqual({ added: ['shop/X-1'], changed: [], removed: [] });

    await fs.rm(dir, { recursive: true });
    await catalog.applyChanges([{ path: dir, kind: 'deleted' }]);
    expect(catalog.itemsOf('shop')).toEqual([]);
    expect(events[1]?.items).toEqual({ added: [], changed: [], removed: ['shop/X-1'] });
  });

  it('removes the items of a removed project', async () => {
    await writeProject(root, 'shop', 'Shop');
    await writeItem(root, 'shop', 'X-1', 'title: X');
    await catalog.load(root);
    events = [];
    await fs.rm(path.join(root, 'projects', 'shop'), { recursive: true });
    await catalog.applyChanges([{ path: path.join(root, 'projects', 'shop'), kind: 'deleted' }]);
    expect(catalog.allItems()).toEqual([]);
    expect(events[0]).toMatchObject({ projects: { removed: ['shop'] }, items: { removed: ['shop/X-1'] } });
  });
});

async function writeItem(base: string, slug: string, folder: string, fm: string): Promise<string> {
  const dir = path.join(base, 'projects', slug, 'items', folder);
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'item.md');
  await fs.writeFile(file, `---\n${fm}\n---\n`, 'utf8');
  return file;
}

describe('Catalog.onDidReceiveFileChanges (S-32)', () => {
  it('hands every raw batch to listeners before applying it', async () => {
    const c = new Catalog();
    const seen: string[][] = [];
    const sub = c.onDidReceiveFileChanges((changes) => seen.push(changes.map((x) => `${x.kind}:${x.path}`)));
    await c.applyChanges([{ path: 'X:/nowhere/a.md', kind: 'changed' }]);
    sub.dispose();
    await c.applyChanges([{ path: 'X:/nowhere/b.md', kind: 'deleted' }]);
    expect(seen).toEqual([['changed:X:/nowhere/a.md']]);
    c.dispose();
  });
});
