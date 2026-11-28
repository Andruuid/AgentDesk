// S-34: filters applied by the index (ftsStore.ts filterClause + searchQuery.ts).
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FtsStore, INDEX_FILE_NAME } from './ftsStore';
import type { ContextDoc, ItemDoc, ProjectDoc, SessionDoc } from './indexDocuments';
import { NameIndex } from './nameIndex';
import { searchAll } from './searchQuery';

let dir: string;
let store: FtsStore;
const NOW = Date.parse('2026-11-28T00:00:00Z');
const stamp = { mtime: 1, size: 1 };

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-filters-'));
  store = FtsStore.open(path.join(dir, INDEX_FILE_NAME), { readOnly: false });
  const project = (slug: string, name: string): ProjectDoc => ({
    kind: 'project',
    file: path.join(dir, slug, 'project.md'),
    slug,
    name,
    archived: false,
    rows: [],
  });
  store.upsert(project('shop-backend', 'Shop Backend'), stamp);
  store.upsert(project('web', 'Storefront'), stamp);
  const item = (o: Partial<ItemDoc> & { itemId: string; title: string }): ItemDoc => ({
    kind: 'item',
    file: path.join(dir, o.itemId, 'item.md'),
    projectSlug: o.itemId.split('/')[0]!,
    key: undefined,
    phase: 'New',
    labels: [],
    branch: undefined,
    updated: '2026-11-01T00:00:00Z',
    archived: false,
    rows: [{ turn: -1, kind: 'title', text: `${o.key ?? ''} ${o.title}` }],
    ...o,
  });
  store.upsert(
    item({
      itemId: 'shop-backend/482',
      key: 'SHOP-482',
      title: 'Checkout discount',
      labels: ['backend'],
      phase: 'In Review',
    }),
    stamp,
  );
  store.upsert(
    item({ itemId: 'shop-backend/500', key: 'SHOP-500', title: 'Rounding of taxes', labels: ['ui'] }),
    stamp,
  );
  store.upsert(item({ itemId: 'web/7', key: 'WEB-7', title: 'Rounding in the cart', labels: ['backend'] }), stamp);
  store.upsert(
    item({
      itemId: 'shop-backend/old',
      key: 'SHOP-100',
      title: 'Old rounding',
      labels: ['backend'],
      archived: true,
      updated: '2026-11-27T00:00:00Z',
    }),
    stamp,
  );
  const session = (id: string, itemId: string | undefined, o: Partial<SessionDoc>): SessionDoc => ({
    kind: 'session',
    file: path.join(dir, 'sessions', `${id}.md`),
    sessionId: id,
    itemId,
    title: id,
    updated: '2026-11-10T00:00:00Z',
    archived: false,
    provider: 'copilot',
    rows: [],
    ...o,
  });
  store.upsert(
    session('s482', 'shop-backend/482', {
      rows: [
        { turn: 0, kind: 'user', text: 'hello' },
        { turn: 14, kind: 'assistant', text: 'the rounding rule' },
      ],
    }),
    stamp,
  );
  store.upsert(
    session('sweb', 'web/7', { provider: 'claude-code', rows: [{ turn: 0, kind: 'assistant', text: 'rounding up' }] }),
    stamp,
  );
  store.upsert(
    session('sinbox', undefined, {
      updated: '2026-09-15T00:00:00Z',
      rows: [{ turn: 0, kind: 'user', text: 'rounding' }],
    }),
    stamp,
  );
  const ctx: ContextDoc = {
    kind: 'context',
    file: path.join(dir, 'shop-backend/482/context/ticket.md'),
    itemId: 'shop-backend/482',
    name: 'ticket.md',
    textKind: 'text',
    updated: '2026-11-05T00:00:00Z',
    archived: false,
    rows: [{ turn: 0, kind: 'context', text: 'rounding to cents' }],
  };
  store.upsert(ctx, stamp);
});

afterEach(async () => {
  store.close();
  await fs.rm(dir, { recursive: true, force: true });
});

const names = new NameIndex();
const search = (q: string) => {
  names.refresh(store);
  return searchAll(store, names, q, { now: NOW });
};
const titles = (q: string) => search(q).map((h) => `${h.type}:${h.title}`);

describe('search filters (S-34)', () => {
  it('project + label + text return only matching Shop Backend items/sessions (AC1)', () => {
    expect(titles('project:shop label:backend rounding').sort()).toEqual(
      ['context:ticket.md', 'item:Old rounding', 'session:s482'].sort(),
    );
    // By name prefix too.
    expect(titles('project:store rounding').sort()).toEqual(['item:Rounding in the cart', 'session:sweb']);
  });

  it('keys, phases, providers and dates filter; a filters-only query lists by recency', () => {
    // Newest first: session (11-10), context file (11-05), item (11-01).
    expect(titles('SHOP-482')).toEqual(['session:s482', 'context:ticket.md', 'item:Checkout discount']);
    expect(titles('phase:"In Review"')).toEqual(['session:s482', 'context:ticket.md', 'item:Checkout discount']);
    expect(titles('provider:claude')).toEqual(['session:sweb']);
    expect(titles('before:2026-10-01 rounding')).toEqual(['session:sinbox']);
    expect(titles('after:2026-11-26 rounding')).toEqual(['item:Old rounding']);
  });

  it('in:archive returns only archived content; without it archived content ranks lower (AC3)', () => {
    expect(titles('in:archive rounding')).toEqual(['item:Old rounding']);
    const items = search('rounding').filter((h) => h.type === 'item');
    expect(items.map((h) => h.title).at(-1)).toBe('Old rounding');
    expect(items).toHaveLength(3);
  });

  it('a transcript hit carries its turn (AC5)', () => {
    expect(search('SHOP-482 rounding').find((h) => h.type === 'session')?.turn).toBe(14);
  });

  it('fuzzy name hits are filtered too', () => {
    expect(titles('project:web discout')).toEqual([]);
    expect(titles('project:shop discout')).toEqual(['item:Checkout discount']);
  });
});
