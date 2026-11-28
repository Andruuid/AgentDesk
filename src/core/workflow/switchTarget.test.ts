import { describe, expect, it } from 'vitest';
import { defaultPhases } from '../model/phases';
import type { ItemEntry } from '../vault/itemRepo';
import { planSwitch, switchableItems, type SwitchInput } from './switchTarget';

const base: SwitchInput = {
  worktreeExists: false,
  repos: ['C:\\repos\\shop'],
  repoExists: true,
  openFolders: ['C:\\repos\\other'],
  hasLiveSession: false,
  platform: 'win32',
};

describe('planSwitch', () => {
  it('opens an existing worktree in this window', () => {
    expect(
      planSwitch({ ...base, worktree: 'C:\\wt\\shop\\SHOP-482', worktreeExists: true, branch: 'feature/x' }),
    ).toEqual({ kind: 'open', folder: 'C:\\wt\\shop\\SHOP-482', newWindow: false });
  });

  it('opens in a new window when this window has a live session', () => {
    expect(planSwitch({ ...base, worktree: 'C:\\wt\\a', worktreeExists: true, hasLiveSession: true })).toMatchObject({
      kind: 'open',
      newWindow: true,
    });
    expect(planSwitch({ ...base, hasLiveSession: true })).toMatchObject({ kind: 'open', newWindow: true });
  });

  // Separators are normalized by the host's `path`; this case runs on every OS.
  it('does not reload when the folder is already open (case-insensitive, trailing separator)', () => {
    expect(
      planSwitch({
        ...base,
        worktree: 'c:\\WT\\a\\',
        worktreeExists: true,
        openFolders: ['C:\\wt\\A'],
        hasLiveSession: true,
      }),
    ).toEqual({ kind: 'here', folder: 'c:\\WT\\a\\' });
  });

  it('falls back to the first repo with a checkout when the worktree is missing', () => {
    expect(planSwitch({ ...base, worktree: 'C:\\wt\\gone', branch: ' feature/SHOP-482 ' })).toEqual({
      kind: 'open',
      folder: 'C:\\repos\\shop',
      newWindow: false,
      checkout: { repo: 'C:\\repos\\shop', branch: 'feature/SHOP-482' },
    });
  });

  it('checks out in place when the repo is the open folder', () => {
    expect(planSwitch({ ...base, branch: 'feature/b', openFolders: ['c:\\Repos\\Shop'] })).toEqual({
      kind: 'here',
      folder: 'C:\\repos\\shop',
      checkout: { repo: 'C:\\repos\\shop', branch: 'feature/b' },
    });
  });

  it('opens the repo without checkout when the item has no branch', () => {
    expect(planSwitch({ ...base, repos: ['', 'C:\\repos\\shop'] })).toEqual({
      kind: 'open',
      folder: 'C:\\repos\\shop',
      newWindow: false,
    });
  });

  it('has nothing to open without worktree and repo', () => {
    expect(planSwitch({ ...base, repos: [], branch: 'x' })).toEqual({ kind: 'here', folder: undefined });
  });

  it('reports a missing repo folder', () => {
    expect(planSwitch({ ...base, repoExists: false })).toEqual({ kind: 'missing', folder: 'C:\\repos\\shop' });
  });

  it('compares case-sensitively on Linux', () => {
    expect(planSwitch({ ...base, platform: 'linux', repos: ['/r/Shop'], openFolders: ['/r/shop'] })).toMatchObject({
      kind: 'open',
    });
  });
});

function entry(folder: string, over: Partial<ItemEntry> = {}, updated?: string): ItemEntry {
  return {
    id: `shop/${folder}`,
    projectSlug: 'shop',
    folder,
    dir: folder,
    file: `${folder}/item.md`,
    key: folder.split('-').slice(0, 2).join('-'),
    title: folder,
    phase: 'Implementation',
    archived: false,
    item: { title: folder, labels: [], pinned: [], archived: false, ...(updated ? { updated } : {}) },
    warning: undefined,
    ...over,
  };
}

describe('switchableItems', () => {
  it('drops archived, invalid and Done items and lists the most recently updated first', () => {
    const items = [
      entry('SHOP-1-old', {}, '2026-01-01T00:00:00Z'),
      entry('SHOP-2-new', {}, '2026-11-01T00:00:00Z'),
      entry('SHOP-3-done', { phase: 'done' }),
      entry('SHOP-4-arch', { archived: true }),
      entry('SHOP-5-bad', { warning: 'invalid' }),
      entry('SHOP-6-none'),
    ];
    expect(switchableItems(items, defaultPhases()).map((i) => i.folder)).toEqual([
      'SHOP-2-new',
      'SHOP-1-old',
      'SHOP-6-none',
    ]);
  });
});
