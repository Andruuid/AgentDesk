// S-16 AC1/AC2: the board search box's item set (catalog filters + index hits).
import { describe, expect, it, vi } from 'vitest';
import type { SearchHit } from '../index/searchQuery';
import type { ItemEntry } from '../vault/itemRepo';
import { pathKey, type SessionEntry } from '../vault/sessionRepo';
import { searchBoard } from './boardSearch';

const item = (id: string, key: string, title: string, labels: string[], o: Partial<ItemEntry> = {}): ItemEntry =>
  ({
    id,
    projectSlug: id.split('/')[0]!,
    folder: id.split('/')[1]!,
    dir: `/v/${id}`,
    file: `/v/${id}/item.md`,
    key,
    title,
    phase: 'Implementation',
    archived: false,
    item: { key, title, phase: 'Implementation', labels, updated: '2026-11-01T00:00:00Z' },
    warning: undefined,
    ...o,
  }) as ItemEntry;

const items = [
  item('shop/482', 'SHOP-482', 'Checkout discount', ['backend']),
  item('shop/500', 'SHOP-500', 'Cart totals', ['frontend']),
  item('web/1', 'WEB-1', 'Landing', ['backend'], { archived: true }),
];
const sessions = [
  { file: '/v/s1.md', dir: '/v', itemId: 'shop/500', id: 's1', title: 'Plan', archived: false, updated: '' },
] as unknown as SessionEntry[];
const catalog = {
  ready: () => Promise.resolve(),
  allItems: () => items,
  allSessions: () => sessions,
  item: (id: string) => items.find((i) => i.id === id),
  project: () => undefined,
  archivedProject: () => undefined,
  sessionByFile: (f: string) => sessions.find((s) => pathKey(s.file) === pathKey(f)),
};
const sessionHit = { type: 'session', file: '/v/s1.md', title: 'Plan' } as SearchHit;

describe('searchBoard', () => {
  it('free text: an item whose session transcript matches is in the result (AC1)', async () => {
    const index = {
      available: true,
      search: vi.fn(() => Promise.resolve({ hits: [sessionHit], notReady: false, partial: false })),
    };
    const r = await searchBoard(catalog, index, 'rounding');
    expect(r).toEqual({ itemIds: ['shop/500'], notReady: false });
    expect(index.search).toHaveBeenCalledWith('rounding', expect.any(Number));
  });

  it('filter-only queries match the catalog without asking the index (AC2)', async () => {
    const index = { available: false, search: vi.fn() };
    const r = await searchBoard(catalog, index, 'label:backend');
    expect(r.itemIds.sort()).toEqual(['shop/482', 'web/1']);
    expect(r.notReady).toBe(false);
    expect(index.search).not.toHaveBeenCalled();
    expect((await searchBoard(catalog, index, 'SHOP-500')).itemIds).toEqual(['shop/500']);
  });

  it('free text without an index matches metadata only and says notReady', async () => {
    const r = await searchBoard(catalog, undefined, 'checkout');
    expect(r).toEqual({ itemIds: ['shop/482'], notReady: true });
    const notReady = { available: true, search: () => Promise.resolve({ hits: [], notReady: true, partial: false }) };
    expect((await searchBoard(catalog, notReady, 'label:frontend cart')).notReady).toBe(true);
  });
});
