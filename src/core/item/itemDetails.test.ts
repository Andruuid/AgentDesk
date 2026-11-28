import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { itemViewSchema } from '../../shared/protocol/item';
import type { ItemEntry } from '../vault/itemRepo';
import type { SessionEntry } from '../vault/sessionRepo';
import {
  affectsItemFiles,
  buildItemView,
  filesTouchedAcrossSessions,
  readItemFiles,
  type ItemFiles,
} from './itemDetails';

let tmp: string;
let dir: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-itemdetails-'));
  dir = path.join(tmp, 'projects', 'shop', 'items', 'SHOP-482-checkout');
  await fs.mkdir(dir, { recursive: true });
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

function entry(fm: Record<string, unknown> = {}): ItemEntry {
  return {
    id: 'shop/SHOP-482-checkout',
    projectSlug: 'shop',
    folder: 'SHOP-482-checkout',
    dir,
    file: path.join(dir, 'item.md'),
    key: 'SHOP-482',
    title: 'Checkout discount codes',
    phase: 'Implementation',
    archived: false,
    item: { title: 'Checkout discount codes', labels: [], pinned: [], archived: false, ...fm } as ItemEntry['item'],
    warning: undefined,
  };
}

function session(over: Partial<SessionEntry>): SessionEntry {
  return {
    file: path.join(dir, 'sessions', 's.md'),
    dir: path.join(dir, 'sessions'),
    itemId: 'shop/SHOP-482-checkout',
    id: 's1',
    title: 'Session',
    titleSource: 'auto',
    provider: 'copilot',
    model: undefined,
    status: 'idle',
    created: '2026-11-01T10:00:00.000Z',
    updated: '2026-11-01T11:00:00.000Z',
    archived: false,
    summary: undefined,
    filesTouched: [],
    warning: undefined,
    ...over,
  };
}

const noFiles: ItemFiles = { notes: '', contextFiles: [], handoff: undefined, warnings: [] };

describe('readItemFiles', () => {
  it('reads the notes body byte-for-byte, the context listing and handoff.md', async () => {
    const body = '\r\n# Notes\r\n\r\nUse `CODE10`.\r\n';
    await fs.writeFile(path.join(dir, 'item.md'), `---\r\ntitle: Checkout\r\n---\r\n${body}`);
    await fs.mkdir(path.join(dir, 'context', 'sub'), { recursive: true });
    await fs.writeFile(path.join(dir, 'context', 'spec.pdf'), Buffer.alloc(1234));
    await fs.writeFile(path.join(dir, 'context', 'a-notes.txt'), 'hi');
    await fs.writeFile(path.join(dir, 'context', '.spec.pdf.agentdesk-tmp-1'), 'x');
    await fs.writeFile(path.join(dir, 'handoff.md'), '## Done\n- a\n');

    const files = await readItemFiles(entry());
    expect(files.notes).toBe(body);
    expect(files.contextFiles).toEqual([
      { name: 'a-notes.txt', size: 2 },
      { name: 'spec.pdf', size: 1234 },
    ]);
    expect(files.handoff).toBe('## Done\n- a\n');
    expect(files.warnings).toEqual([]);
  });

  it('tolerates a missing context folder, handoff and item.md', async () => {
    const files = await readItemFiles(entry());
    expect(files).toEqual({ notes: '', contextFiles: [], handoff: undefined, warnings: [] });
  });

  it('shows the whole file as notes when there is no front-matter', async () => {
    await fs.writeFile(path.join(dir, 'item.md'), 'just text');
    expect((await readItemFiles(entry())).notes).toBe('just text');
  });
});

describe('buildItemView', () => {
  it('joins catalog data and files into a valid view', () => {
    const view = buildItemView({
      item: entry({ labels: ['backend', 'plain'], branch: ' feature/shop-482 ', worktree: 'C:\\wt\\shop' }),
      project: { name: 'Shop', project: { name: 'Shop', color: 'orange' } } as never,
      labels: [{ name: 'backend', color: 'blue' }, { name: 'plain' }],
      sessions: [
        session({ id: 'a', title: 'Newest', file: '/s/a.md', provider: 'claude-code', model: 'opus' }),
        session({ id: 'b', title: 'Archived', file: '/s/b.md', archived: true }),
        session({ id: 'c', title: 'Older', file: '/s/c.md', provider: undefined }),
      ],
      statusOf: (id) => (id === 'a' ? 'needs-input' : undefined),
      files: { notes: 'n', contextFiles: [{ name: 'x', size: 1 }], handoff: 'h', warnings: [] },
      theme: 'dark',
    });
    expect(itemViewSchema.safeParse(view).success).toBe(true);
    expect(view).toMatchObject({
      id: 'shop/SHOP-482-checkout',
      projectName: 'Shop',
      key: 'SHOP-482',
      phase: 'Implementation',
      branch: 'feature/shop-482',
      worktree: 'C:\\wt\\shop',
      notes: 'n',
      handoff: 'h',
      contextFiles: [{ name: 'x', size: 1 }],
    });
    expect(view.color).toMatch(/^#/);
    expect(view.labels[0]!.color).toMatch(/^#/);
    expect(view.labels[1]).toEqual({ name: 'plain' });
    expect(view.sessions.map((s) => [s.title, s.provider, s.live])).toEqual([
      ['Newest', 'claude-code', 'needs-input'],
      ['Older', undefined, undefined],
    ]);
  });

  it('has no handoff field when there is no handoff.md, and passes the item warning on', () => {
    const view = buildItemView({
      item: { ...entry(), item: undefined, warning: 'invalid YAML' },
      project: undefined,
      labels: [],
      sessions: [],
      files: noFiles,
      theme: 'light',
    });
    expect('handoff' in view).toBe(false);
    expect(view).toMatchObject({ projectName: 'shop', warning: 'invalid YAML', labels: [], sessions: [] });
    expect(itemViewSchema.safeParse(view).success).toBe(true);
  });

  it('lists pins with missing ones flagged and marks pinned context files (S-13)', () => {
    const view = buildItemView({
      item: entry({ pinned: ['vault:context/Ticket.md', 'repo:shop-api/docs/gone.md'] }),
      project: undefined,
      labels: [],
      sessions: [],
      files: {
        ...noFiles,
        contextFiles: [
          { name: 'spec.pdf', size: 1 },
          { name: 'Ticket.md', size: 2 },
        ],
      },
      theme: 'light',
      missingPins: new Set(['repo:shop-api/docs/gone.md']),
    });
    expect(view.contextFiles.map((f) => f.pinned)).toEqual([false, true]);
    expect(view.pins).toEqual([
      { pin: 'vault:context/Ticket.md', label: 'context/Ticket.md', missing: false },
      { pin: 'repo:shop-api/docs/gone.md', label: 'shop-api/docs/gone.md', missing: true },
    ]);
    expect(itemViewSchema.safeParse(view).success).toBe(true);
  });
});

describe('affectsItemFiles', () => {
  const d = 'C:\\v\\projects\\shop\\items\\SHOP-1';
  it.each([
    [`${d}\\item.md`, true],
    [`${d}\\ITEM.MD`, true],
    [`${d}\\handoff.md`, true],
    [`${d}\\context`, true],
    [`${d}\\context\\spec.pdf`, true],
    [`${d}\\context\\.spec.pdf.agentdesk-tmp-1`, false],
    [`${d}\\context\\sub\\deep.txt`, false],
    [`${d}\\sessions\\a.md`, false],
    [`${d}`, false],
    ['C:\\v\\projects\\shop\\items\\SHOP-10\\item.md', false],
  ])('%s → %s', (p, expected) => {
    if (process.platform !== 'win32') return; // Windows paths
    expect(affectsItemFiles(d, p, 'win32')).toBe(expected);
  });
});

describe('files touched across sessions (S-26)', () => {
  it('lists a file two sessions touched once, with both sessions, newest first (AC5)', () => {
    const rows = filesTouchedAcrossSessions(
      [
        session({ id: 'new', title: 'Newest', file: 'C:\\v\\s\\b.md', filesTouched: ['src/checkout.ts', 'README.md'] }),
        session({ id: 'arch', title: 'Archived', file: 'C:\\v\\s\\x.md', archived: true, filesTouched: ['old.ts'] }),
        session({
          id: 'old',
          title: 'Older',
          file: 'C:\\v\\s\\a.md',
          filesTouched: ['C:\\Repo\\SRC\\Checkout.ts', 'C:\\elsewhere\\notes.txt'],
        }),
      ],
      'C:\\repo',
      'win32',
    );
    expect(rows.map((r) => r.label)).toEqual(['C:\\elsewhere\\notes.txt', 'README.md', 'src\\checkout.ts']);
    const checkout = rows[2]!;
    expect(checkout.path?.toLowerCase()).toBe('c:\\repo\\src\\checkout.ts');
    expect(checkout.sessions).toEqual([
      { file: 'C:\\v\\s\\b.md', title: 'Newest' },
      { file: 'C:\\v\\s\\a.md', title: 'Older' },
    ]);
    expect(rows.some((r) => r.label === 'old.ts')).toBe(false);
  });

  it('keeps relative entries without a repo (not openable) and skips junk entries', () => {
    const rows = filesTouchedAcrossSessions(
      [session({ filesTouched: ['src/a.ts', '', 'SRC/A.ts'] as string[] })],
      undefined,
      'win32',
    );
    expect(rows).toEqual([
      { label: 'src\\a.ts', sessions: [{ file: path.join(dir, 'sessions', 's.md'), title: 'Session' }] },
    ]);
  });

  it('the view strips the handoff front-matter and carries the files touched', () => {
    const view = buildItemView({
      item: entry({ worktree: path.join(tmp, 'wt') }),
      project: undefined,
      labels: [],
      sessions: [session({ filesTouched: ['src/checkout.ts'] })],
      files: { ...noFiles, handoff: '---\nsession: s1\n---\n\n# Handoff\n\n## Done\n- a\n' },
      theme: 'dark',
    });
    expect(view.handoff).toBe('\n# Handoff\n\n## Done\n- a\n');
    expect(view.filesTouched).toEqual([expect.objectContaining({ path: path.join(tmp, 'wt', 'src', 'checkout.ts') })]);
    expect(itemViewSchema.safeParse(view).success).toBe(true);
  });
});
