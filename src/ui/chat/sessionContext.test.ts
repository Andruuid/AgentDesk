// Runs in Node: sessionContext.ts has no vscode import.
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readItemEntry } from '../../core/vault/itemRepo';
import { parseProjectFile, type ProjectEntry } from '../../core/vault/vaultReader';
import { headerInfo } from './chatHeaderInfo';
import { inboxPlace, itemPlace } from './sessionContext';
import { Catalog } from '../../core/vault/catalog';

let root: string;
let repo: string;
let itemDir: string;

function project(repos: string[]): ProjectEntry {
  const text = `---\nname: Shop Backend\ncolor: orange\nicon: "🛒"\nrepos: ${JSON.stringify(repos)}\n---\n`;
  const dir = path.join(root, 'projects', 'shop');
  return {
    slug: 'shop',
    dir,
    file: path.join(dir, 'project.md'),
    name: 'Shop Backend',
    project: parseProjectFile(text).project,
    warning: undefined,
  };
}

async function writeItem(extra = ''): Promise<void> {
  await fs.writeFile(
    path.join(itemDir, 'item.md'),
    `---\nkey: SHOP-482\ntitle: Checkout discount codes\nphase: Implementation\n${extra}---\nCodes are case-insensitive.\r\n`,
  );
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-ctx-'));
  repo = path.join(root, 'repo');
  itemDir = path.join(root, 'projects', 'shop', 'items', 'SHOP-482-checkout');
  await fs.mkdir(path.join(itemDir, 'context'), { recursive: true });
  await fs.mkdir(repo);
  await fs.writeFile(path.join(itemDir, 'context', 'spec.pdf'), 'x');
  await fs.writeFile(path.join(itemDir, 'context', 'ticket.md'), 'y');
  await writeItem();
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('itemPlace (S-20)', () => {
  it('runs in repos[0] with the context folder and a system context (AC1, AC2)', async () => {
    const item = (await readItemEntry(root, 'shop', 'SHOP-482-checkout'))!;
    const r = await itemPlace(item, project([repo, path.join(root, 'other')]));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.place.cwd).toBe(repo);
    expect(r.place.extraReadDirs).toEqual([path.join(itemDir, 'context')]);
    for (const s of [
      'SHOP-482',
      'Checkout discount codes',
      'Implementation',
      'Codes are case-insensitive.',
      'spec.pdf',
      'ticket.md',
    ]) {
      expect(r.place.systemContext).toContain(s);
    }
    expect(r.place.notices).toEqual([]);
  });

  it('prefers an existing worktree; a missing one falls back to the repo with a notice', async () => {
    const wt = path.join(root, 'wt');
    await fs.mkdir(wt);
    await writeItem(`worktree: ${JSON.stringify(wt)}\n`);
    let item = (await readItemEntry(root, 'shop', 'SHOP-482-checkout'))!;
    let r = await itemPlace(item, project([repo]));
    expect(r.ok && r.place.cwd).toBe(wt);

    await fs.rm(wt, { recursive: true });
    item = (await readItemEntry(root, 'shop', 'SHOP-482-checkout'))!;
    r = await itemPlace(item, project([repo]));
    expect(r.ok && r.place.cwd).toBe(repo);
    expect(r.ok && r.place.notices[0]).toMatch(/worktree/);
  });

  it('refuses a project without repos (the caller offers Edit Project)', async () => {
    const item = (await readItemEntry(root, 'shop', 'SHOP-482-checkout'))!;
    const r = await itemPlace(item, project([]));
    expect(r).toMatchObject({ ok: false, reason: 'noRepos' });
    expect(!r.ok && r.message).toMatch(/Shop Backend.*Edit Project/);
  });

  it('puts handoff.md into the system context of a new session, before the pins (S-26 AC3)', async () => {
    const item = (await readItemEntry(root, 'shop', 'SHOP-482-checkout'))!;
    let r = await itemPlace(item, project([repo]));
    expect(r.ok && r.place.systemContext).not.toContain('Handoff');
    await fs.writeFile(
      path.join(itemDir, 'handoff.md'),
      '---\r\nsession: s1\r\nsessionTitle: Rounding\r\ncreated: 2026-11-20T10:00:00.000Z\r\n---\r\n\r\n# Handoff\r\n\r\n## Next steps\r\n- Add the cap test\r\n',
    );
    await writeItem('pinned: ["vault:context/ticket.md"]\n');
    r = await itemPlace((await readItemEntry(root, 'shop', 'SHOP-482-checkout'))!, project([repo]));
    const ctx = r.ok ? r.place.systemContext : '';
    expect(ctx).toContain('## Handoff from the last session');
    expect(ctx).toContain('Where the last session ("Rounding" on 2026-11-20) left off:');
    expect(ctx).toContain('### Next steps\n- Add the cap test');
    expect(ctx).not.toContain('session: s1');
    expect(ctx.indexOf('Handoff from the last session')).toBeLessThan(ctx.indexOf('Pinned file:'));
  });

  it('Inbox sessions get the given folder and no context', () => {
    expect(inboxPlace('C:\\work')).toEqual({ cwd: 'C:\\work', extraReadDirs: [], systemContext: '', notices: [] });
  });
});

describe('headerInfo (S-20 AC4)', () => {
  it('shows project emoji and colors, item key/title and phase', async () => {
    await fs.writeFile(
      path.join(root, 'projects', 'shop', 'project.md'),
      '---\nname: Shop Backend\ncolor: orange\nicon: "🛒"\n---\n',
    );
    const catalog = new Catalog();
    await catalog.load(root);
    const h = headerInfo(catalog, 'shop/SHOP-482-checkout');
    expect(h).toEqual({
      project: {
        name: 'Shop Backend',
        emoji: '🛒',
        colors: expect.objectContaining({ dark: '#F0883E', light: '#BC4C00' }),
      },
      item: { key: 'SHOP-482', title: 'Checkout discount codes' },
      phase: 'Implementation',
    });
    expect(headerInfo(catalog, undefined)).toEqual({});
    catalog.dispose();
  });
});
