import { describe, expect, it } from 'vitest';
import {
  EMPTY_FILTER,
  type BoardFilter,
  filterColumns,
  filterOptions,
  isFilterActive,
  matchCardText,
  parseStoredFilter,
  searchMatcher,
} from './boardFilter';
import type { BoardCard, BoardColumn } from './protocol/board';

const card = (id: string, over: Partial<BoardCard> = {}): BoardCard => ({
  id,
  projectSlug: 'shop',
  projectName: 'Shop',
  title: id,
  labels: [],
  sessionCount: 0,
  providers: [],
  ...over,
});

const columns: BoardColumn[] = [
  {
    id: 'implementation',
    name: 'Implementation',
    unknown: false,
    done: false,
    cards: [
      card('shop/482', {
        key: 'SHOP-482',
        title: 'Discount codes',
        labels: [{ name: 'Backend' }],
        branch: 'feature/shop-482-rounding',
        providers: ['claude-code', 'copilot'],
        sessionCount: 2,
      }),
      card('web/1', { projectSlug: 'web', projectName: 'Web', title: 'Landing page', labels: [{ name: 'ui' }] }),
      card('shop/7', { title: 'Cart', labels: [{ name: 'backend' }], providers: ['copilot'] }),
    ],
  },
  { id: 'done', name: 'Done', unknown: false, done: true, cards: [card('shop/1', { title: 'Old' })] },
];

const ids = (f: BoardFilter) => filterColumns(columns, f).flatMap((c) => c.cards.map((x) => x.id));
const f = (over: Partial<BoardFilter>): BoardFilter => ({ ...EMPTY_FILTER, ...over });

describe('filterColumns', () => {
  it('hides Done cards unless showDone, and reports how many', () => {
    expect(ids(EMPTY_FILTER)).toEqual(['shop/482', 'web/1', 'shop/7']);
    expect(filterColumns(columns, EMPTY_FILTER)[1]).toMatchObject({ cards: [], hiddenDone: 1 });
    expect(ids(f({ showDone: true }))).toContain('shop/1');
  });

  it('filters by project and label together (labels case-insensitive)', () => {
    expect(ids(f({ project: 'shop' }))).toEqual(['shop/482', 'shop/7']);
    expect(ids(f({ project: 'shop', label: 'BACKEND' }))).toEqual(['shop/482', 'shop/7']);
    expect(ids(f({ project: 'web', label: 'backend' }))).toEqual([]);
  });

  it('filters by provider: only items with a session of that provider', () => {
    expect(ids(f({ provider: 'claude-code' }))).toEqual(['shop/482']);
    expect(ids(f({ provider: 'copilot' }))).toEqual(['shop/482', 'shop/7']);
  });

  it('matches free text in title, key, labels and branch; every term must match', () => {
    expect(ids(f({ text: 'shop-482' }))).toEqual(['shop/482']);
    expect(ids(f({ text: ' rounding ' }))).toEqual(['shop/482']);
    expect(ids(f({ text: 'ui' }))).toEqual(['web/1']);
    expect(ids(f({ text: 'discount backend' }))).toEqual(['shop/482']);
    expect(ids(f({ text: 'discount ui' }))).toEqual([]);
    expect(matchCardText(columns[0]!.cards[1]!, 'LANDING')).toBe(true);
  });

  it('takes a pluggable text matcher (S-16 index search)', () => {
    const hits = new Set(['shop/7']);
    const out = filterColumns(columns, f({ text: 'anything' }), (c) => hits.has(c.id));
    expect(out[0]!.cards.map((c) => c.id)).toEqual(['shop/7']);
  });

  it('keeps the card array when nothing is filtered out', () => {
    expect(filterColumns(columns, EMPTY_FILTER)[0]!.cards).toBe(columns[0]!.cards);
  });
});

describe('S-16: archived cards and search results', () => {
  const withArchived: BoardColumn[] = [
    { ...columns[0]!, cards: [...columns[0]!.cards, card('shop/9', { title: 'Old cart', archived: true })] },
    { ...columns[1]!, cards: [...columns[1]!.cards, card('shop/8', { title: 'Shipped', archived: true })] },
  ];
  const shown = (fl: BoardFilter) => filterColumns(withArchived, fl).flatMap((c) => c.cards.map((x) => x.id));

  it('archived cards show only with showArchived, also in a hidden Done column', () => {
    expect(shown(EMPTY_FILTER)).toEqual(['shop/482', 'web/1', 'shop/7']);
    expect(shown(f({ showArchived: true }))).toEqual(['shop/482', 'web/1', 'shop/7', 'shop/9', 'shop/8']);
    expect(filterColumns(withArchived, f({ showArchived: true }))[1]).toMatchObject({ hiddenDone: 1 });
    expect(shown(f({ showArchived: true, project: 'web' }))).toEqual(['web/1']);
  });

  it('searchMatcher limits cards to the result set while the other filters still apply', () => {
    const m = searchMatcher(new Set(['shop/7', 'web/1', 'shop/9']));
    const res = (fl: BoardFilter) => filterColumns(withArchived, fl, m).flatMap((c) => c.cards.map((x) => x.id));
    expect(res(f({ text: 'rounding' }))).toEqual(['web/1', 'shop/7']);
    expect(res(f({ text: 'rounding', showArchived: true, project: 'shop' }))).toEqual(['shop/7', 'shop/9']);
    expect(res(f({ text: '' }))).toEqual(['shop/482', 'web/1', 'shop/7']);
  });

  it('older stored filters without showArchived still parse', () => {
    expect(parseStoredFilter({ text: '', showDone: false })).toEqual({ text: '', showDone: false });
    expect(parseStoredFilter({ text: '', showDone: false, showArchived: true }).showArchived).toBe(true);
  });
});

describe('filter helpers', () => {
  it('lists options from all cards and keeps a selected value that is gone', () => {
    expect(filterOptions(columns)).toEqual({
      projects: [
        { slug: 'shop', name: 'Shop' },
        { slug: 'web', name: 'Web' },
      ],
      labels: ['Backend', 'ui'],
      providers: ['claude-code', 'copilot'],
    });
    const o = filterOptions(columns, f({ project: 'gone', label: 'old', provider: 'echo' }));
    expect(o.projects.map((p) => p.slug)).toContain('gone');
    expect(o.labels).toContain('old');
    expect(o.providers).toContain('echo');
  });

  it('parses a stored filter, falling back to the empty one', () => {
    expect(parseStoredFilter({ project: 'shop', text: 'x', showDone: true })).toEqual({
      project: 'shop',
      text: 'x',
      showDone: true,
    });
    expect(parseStoredFilter(undefined)).toEqual(EMPTY_FILTER);
    expect(parseStoredFilter({ text: 1 })).toEqual(EMPTY_FILTER);
    expect(isFilterActive(EMPTY_FILTER)).toBe(false);
    expect(isFilterActive(f({ text: '  ' }))).toBe(false);
    expect(isFilterActive(f({ label: 'ui' }))).toBe(true);
  });
});
