import { describe, expect, it } from 'vitest';
import { NameIndex } from './nameIndex';

const docs = [
  { id: 1, kind: 'item' as const, title: 'Checkout discount codes', key: 'SHOP-482', labels: 'backend' },
  { id: 2, kind: 'session' as const, title: 'Fix rounding of totals', key: '', labels: '' },
  { id: 3, kind: 'item' as const, title: 'Order export', key: 'SHOP-17', labels: 'reporting' },
];

describe('NameIndex', () => {
  it('matches typos and prefixes (AC4)', () => {
    const n = new NameIndex();
    n.rebuild(docs);
    expect(n.search('discout').map((h) => h.doc)).toEqual([1]);
    expect(n.search('checkout disc').map((h) => h.doc)).toEqual([1]);
    expect(n.search('roundng').map((h) => [h.doc, h.kind])).toEqual([[2, 'session']]);
    expect(n.search('shop 17').map((h) => h.doc)).toEqual([3]);
    expect(n.search('backend').map((h) => h.doc)).toEqual([1]);
    expect(n.search('   ')).toEqual([]);
  });

  it('rebuilds from the store only when its version changed, throttled', () => {
    let version = 'a';
    let builds = 0;
    let t = 0;
    const store = {
      version: () => version,
      nameDocs: () => (builds++, docs),
    };
    const n = new NameIndex({ minRebuildMs: 1_000, now: () => t });
    n.refresh(store);
    n.refresh(store);
    expect(builds).toBe(1);
    version = 'b';
    t = 500;
    n.refresh(store);
    expect(builds).toBe(1);
    t = 1_500;
    n.refresh(store);
    expect(builds).toBe(2);
    n.clear();
    expect(n.search('order')).toEqual([]);
  });
});
