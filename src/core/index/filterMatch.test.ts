// S-34 AC4: the tree filter's match over the catalog.
import { describe, expect, it } from 'vitest';
import type { ItemEntry } from '../vault/itemRepo';
import { pathKey, type SessionEntry } from '../vault/sessionRepo';
import { matchCatalog } from './filterMatch';
import { parseQuery } from './queryParser';
import type { SearchHit } from './searchQuery';

const item = (id: string, key: string, title: string, o: Partial<ItemEntry> = {}): ItemEntry =>
  ({
    id,
    projectSlug: id.split('/')[0]!,
    folder: id.split('/')[1]!,
    dir: `/v/${id}`,
    file: `/v/${id}/item.md`,
    key,
    title,
    phase: 'New',
    archived: false,
    item: { key, title, phase: 'New', labels: ['backend'], updated: '2026-11-01T00:00:00Z' },
    warning: undefined,
    ...o,
  }) as ItemEntry;
const session = (
  file: string,
  itemId: string | undefined,
  title: string,
  o: Partial<SessionEntry> = {},
): SessionEntry =>
  ({
    file,
    dir: '/v',
    itemId,
    id: file,
    title,
    provider: 'copilot',
    updated: '2026-11-02T00:00:00Z',
    archived: false,
    summary: undefined,
    ...o,
  }) as SessionEntry;

const items = [
  item('shop/482', 'SHOP-482', 'Checkout discount'),
  item('shop/500', 'SHOP-500', 'Rounding'),
  item('web/1', 'WEB-1', 'Cart', { archived: true }),
];
const sessions = [
  session('/v/s1.md', 'shop/482', 'Discount plan'),
  session('/v/s2.md', 'shop/482', 'Tests', { provider: 'claude-code' }),
  session('/v/s3.md', 'shop/500', 'Rounding talk'),
  session('/v/s4.md', undefined, 'Inbox rounding'),
  session('/v/s5.md', 'web/1', 'Old cart', { archived: true }),
];
const catalog = {
  allItems: () => items,
  allSessions: () => sessions,
  item: (id: string) => items.find((i) => i.id === id),
  project: (slug: string) => (slug === 'shop' ? ({ name: 'Shop Backend' } as never) : undefined),
  archivedProject: () => undefined,
  sessionByFile: (f: string) => sessions.find((s) => pathKey(s.file) === pathKey(f)),
};
const match = (q: string, hits: SearchHit[] = []) => matchCatalog(catalog, parseQuery(q), hits);

describe('matchCatalog (tree filter)', () => {
  it('a ticket key shows only that item with all its sessions and its project (AC4)', () => {
    const m = match('SHOP-482');
    expect([...m.items]).toEqual(['shop/482']);
    expect([...m.wholeItems]).toEqual(['shop/482']);
    expect([...m.projects]).toEqual(['shop']);
    expect(m.inbox).toBe(false);
    expect(m.archivedProjects.size).toBe(0);
  });

  it('text matches item and session titles; a session-only match shows its item as path', () => {
    const m = match('rounding');
    expect([...m.wholeItems]).toEqual(['shop/500']);
    expect(m.inbox).toBe(true);
    expect([...m.sessions].sort()).toEqual([pathKey('/v/s3.md'), pathKey('/v/s4.md')].sort());
    const p = match('provider:claude');
    expect([...p.items]).toEqual(['shop/482']);
    expect(p.wholeItems.size).toBe(0);
    expect([...p.sessions]).toEqual([pathKey('/v/s2.md')]);
  });

  it('archived matches go to the Archive; index hits add full-text matches', () => {
    const a = match('in:archive');
    expect([...a.archivedProjects]).toEqual(['web']);
    expect(a.projects.size).toBe(0);
    const h = match('voucher', [{ type: 'session', file: '/v/s1.md' } as SearchHit]);
    expect([...h.sessions]).toEqual([pathKey('/v/s1.md')]);
    expect([...h.items]).toEqual(['shop/482']);
  });
});
