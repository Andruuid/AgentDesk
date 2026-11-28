import { describe, expect, it } from 'vitest';
import type { ItemEntry } from '../vault/itemRepo';
import { keyInBranch, matchBranch, titleAfter, type BranchMatchInput } from './branchMatcher';

function item(
  id: string,
  fm: { key?: string; branch?: string; updated?: string; archived?: boolean } = {},
  warning?: string,
): ItemEntry {
  const [projectSlug = '', folder = ''] = id.split('/');
  return {
    id,
    projectSlug,
    folder,
    dir: `C:\\vault\\projects\\${projectSlug}\\items\\${folder}`,
    file: `C:\\vault\\projects\\${projectSlug}\\items\\${folder}\\item.md`,
    key: fm.key,
    title: folder,
    phase: 'New',
    archived: fm.archived ?? false,
    item: warning ? undefined : { title: folder, labels: [], pinned: [], archived: fm.archived ?? false, ...fm },
    warning,
  };
}

const repos: Record<string, string[]> = { shop: ['C:\\src\\shop'], admin: ['C:\\src\\admin'] };
function run(branch: string, items: ItemEntry[], repoPath?: string): ReturnType<typeof matchBranch> {
  const input: BranchMatchInput = { branch, items, repoPath, reposOf: (s) => repos[s] ?? [], platform: 'win32' };
  return matchBranch(input);
}

describe('matchBranch', () => {
  const shop482 = item('shop/SHOP-482-checkout', { key: 'SHOP-482' });

  it('matches the key as a whole token, ignoring case', () => {
    for (const b of ['feature/SHOP-482-x', 'shop-482', 'bugfix/SHOP-482', 'feature/shop-482_discounts', 'SHOP-482']) {
      expect(run(b, [shop482]), b).toMatchObject({ kind: 'item', item: { id: shop482.id }, by: 'key' });
    }
  });

  it('does not match a key inside a longer key or number', () => {
    for (const b of ['feature/SHOP-4821', 'feature/XSHOP-482', 'feature/SHOP-482a']) {
      expect(run(b, [shop482]).kind, b).not.toBe('item');
    }
  });

  it('prefers an exact branch match over a key match', () => {
    const other = item('shop/discounts', { branch: 'feature/SHOP-482-x' });
    expect(run('feature/SHOP-482-x', [shop482, other])).toMatchObject({ item: { id: other.id }, by: 'branch' });
    expect(run('refs/heads/feature/SHOP-482-x', [shop482, other])).toMatchObject({ by: 'branch' });
  });

  it('prefers the project that lists the repo, then the most recently updated', () => {
    const a = item('shop/a', { key: 'CORE-1', updated: '2026-01-01T00:00:00Z' });
    const b = item('admin/b', { key: 'CORE-1', updated: '2026-05-01T00:00:00Z' });
    expect(run('feature/CORE-1', [a, b], 'C:\\SRC\\shop\\')).toMatchObject({ item: { id: a.id } });
    expect(run('feature/CORE-1', [a, b], 'C:\\other')).toMatchObject({ item: { id: b.id } });
    expect(run('feature/CORE-1', [a, b])).toMatchObject({ item: { id: b.id } });
  });

  it('never matches archived or unreadable items', () => {
    const archived = item('shop/old', { key: 'SHOP-1', archived: true });
    const broken = item('shop/broken', {}, 'invalid YAML');
    expect(run('feature/SHOP-1', [archived]).kind).toBe('none');
    expect(run('shop/broken', [{ ...broken, key: 'SHOP-2' }]).kind).not.toBe('item');
  });

  it('reports an unknown upper-case key with a title from the slug', () => {
    expect(run('feature/SHOP-500-refunds', [shop482])).toEqual({
      kind: 'unknown-key',
      key: 'SHOP-500',
      title: 'Refunds',
    });
    expect(run('bugfix-AB2-7_fix-login-page', [])).toEqual({
      kind: 'unknown-key',
      key: 'AB2-7',
      title: 'Fix login page',
    });
  });

  it('has no unknown key for lower-case names, plain branches or keys of archived items', () => {
    expect(run('feature/shop-500-refunds', []).kind).toBe('none');
    expect(run('main', [shop482]).kind).toBe('none');
    expect(run('release-2024', []).kind).toBe('none');
    expect(run('feature/SHOP-1', [item('shop/old', { key: 'SHOP-1', archived: true })]).kind).toBe('none');
    expect(run('  ', [shop482]).kind).toBe('none');
  });
});

describe('helpers', () => {
  it('keyInBranch escapes the key', () => {
    expect(keyInBranch('A.B-1', 'feature/AXB-1')).toBe(false);
    expect(keyInBranch('A.B-1', 'feature/a.b-1')).toBe(true);
    expect(keyInBranch(' ', 'x')).toBe(false);
  });

  it('titleAfter makes words from the slug', () => {
    expect(titleAfter('-checkout-discount_codes')).toBe('Checkout discount codes');
    expect(titleAfter('')).toBe('');
  });
});
