import { describe, expect, it } from 'vitest';
import { newSessionMeta, serializeSessionFile, type Turn } from '../session/sessionFile';
import { buildItemFile } from '../vault/itemRepo';
import {
  contextDocument,
  contextTextKind,
  itemDocument,
  projectDocument,
  sessionDocument,
  TITLE_TURN,
  type SessionRef,
} from './indexDocuments';

function sessionText(opts: { id: string; title: string; updated?: string; summary?: string; turns: Turn[] }): string {
  const meta = newSessionMeta({
    id: opts.id,
    provider: 'lm',
    title: opts.title,
    now: new Date('2026-11-01T10:00:00Z'),
  });
  if (opts.updated) meta.updated = opts.updated;
  if (opts.summary) meta.summary = opts.summary;
  return serializeSessionFile({ meta, turns: opts.turns });
}

const ref: SessionRef = {
  file: 'C:/v/inbox/sessions/a.md',
  id: 'cat-id',
  title: 'Catalog title',
  updated: '2026-01-01',
  archived: false,
};

describe('sessionDocument', () => {
  it('makes a title/summary row and one row per turn, tool output included', () => {
    const text = sessionText({
      id: 's1',
      title: 'Fix rounding',
      summary: 'Cents were off',
      turns: [
        { kind: 'user', text: 'Why is the total wrong?' },
        {
          kind: 'tool',
          callId: 'c1',
          tool: 'grep',
          toolKind: 'search',
          title: 'Search',
          ok: true,
          output: 'found halfeven in money.ts',
        },
        { kind: 'shell', callId: 'c2', command: 'npm test', output: 'all green' },
        { kind: 'assistant', text: 'Use banker rounding.' },
      ],
    });
    const doc = sessionDocument(ref, text);
    expect(doc.sessionId).toBe('s1');
    expect(doc.title).toBe('Fix rounding');
    expect(doc.rows[0]).toEqual({ turn: TITLE_TURN, kind: 'title', text: 'Fix rounding\nCents were off' });
    expect(doc.rows.map((r) => [r.turn, r.kind])).toEqual([
      [-1, 'title'],
      [0, 'user'],
      [1, 'tool'],
      [2, 'shell'],
      [3, 'assistant'],
    ]);
    expect(doc.rows[2]?.text).toContain('found halfeven in money.ts');
    expect(doc.rows[3]?.text).toBe('npm test\nall green');
  });

  it('falls back to the catalog entry when the front-matter is invalid', () => {
    const doc = sessionDocument(ref, 'no front-matter here');
    expect(doc).toMatchObject({ sessionId: 'cat-id', title: 'Catalog title', updated: '2026-01-01' });
    expect(doc.rows).toEqual([{ turn: TITLE_TURN, kind: 'title', text: 'Catalog title' }]);
  });
});

describe('itemDocument / contextDocument / projectDocument', () => {
  const ref = {
    file: 'C:/v/item.md',
    itemId: 'shop/SHOP-1-x',
    projectSlug: 'shop',
    projectName: 'Shop Backend',
    archived: false,
  };

  it('indexes key, title, labels, branch, project and the notes body', () => {
    const text = buildItemFile(
      {
        key: 'SHOP-1',
        title: 'Discounts',
        phase: 'Review',
        labels: ['backend', 'pricing'],
        branch: 'feature/x',
        body: 'My notes\r\n',
      },
      new Date('2026-11-01T00:00:00Z'),
    );
    const doc = itemDocument(ref, text);
    expect(doc).toMatchObject({
      key: 'SHOP-1',
      title: 'Discounts',
      phase: 'Review',
      labels: ['backend', 'pricing'],
      branch: 'feature/x',
    });
    expect(doc.rows.map((r) => [r.kind, r.text])).toEqual([
      ['title', 'SHOP-1\nDiscounts'],
      ['meta', 'backend pricing\nfeature/x\nShop Backend\nReview'],
      ['notes', 'My notes\r\n'],
    ]);
  });

  it('falls back to the folder name for an invalid item.md', () => {
    const doc = itemDocument(ref, 'just text');
    expect(doc.title).toBe('SHOP-1-x');
    expect(doc.rows.find((r) => r.kind === 'notes')?.text).toBe('just text');
  });

  it('context: text for md/txt, name only for others (S-33 hook)', () => {
    expect(contextTextKind('a/ticket.MD', 10)).toBe('text');
    expect(contextTextKind('a/spec.pdf', 10)).toBe('pdf');
    expect(contextTextKind('a/huge.txt', 1e9)).toBe('none');
    const doc = contextDocument(
      { file: 'f', itemId: 'i', name: 'sub/ticket.md', archived: true, mtime: 0 },
      'text',
      'hi',
    );
    expect(doc.rows.map((r) => r.kind)).toEqual(['title', 'context']);
    expect(doc.updated).toBe('1970-01-01T00:00:00.000Z');
  });

  it('project: the display name, or the slug', () => {
    const r = { file: 'p', slug: 'shop', archived: false };
    expect(projectDocument(r, '---\nname: Shop\n---\n').name).toBe('Shop');
    expect(projectDocument(r, 'broken').name).toBe('shop');
  });
});
