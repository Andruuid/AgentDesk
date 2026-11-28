import { describe, expect, it } from 'vitest';
import { defaultPhases } from '../model/phases';
import type { ItemEntry } from '../vault/itemRepo';
import { buildBoardModel, phaseForColumn, type BoardInput } from './boardModel';

function item(folder: string, fm: Record<string, unknown> | undefined, projectSlug = 'shop'): ItemEntry {
  return {
    id: `${projectSlug}/${folder}`,
    projectSlug,
    folder,
    dir: `/v/projects/${projectSlug}/items/${folder}`,
    file: `/v/projects/${projectSlug}/items/${folder}/item.md`,
    key: fm?.key as string | undefined,
    title: (fm?.title as string | undefined) ?? folder,
    phase: fm?.phase as string | undefined,
    archived: (fm?.archived as boolean | undefined) ?? false,
    item: fm ? ({ labels: [], pinned: [], archived: false, ...fm } as unknown as ItemEntry['item']) : undefined,
    warning: fm ? undefined : 'invalid YAML',
  };
}

const projects: Record<string, { name: string; project: { name: string; color?: string } }> = {
  shop: { name: 'Shop', project: { name: 'Shop', color: 'orange' } },
  web: { name: 'Web', project: { name: 'Web' } },
};

function input(items: ItemEntry[], over: Partial<BoardInput> = {}): BoardInput {
  return {
    phases: defaultPhases(),
    items,
    project: (slug) => projects[slug] as never,
    labels: [{ name: 'backend', color: 'blue' }, { name: 'plain' }],
    theme: 'dark',
    ...over,
  };
}

describe('buildBoardModel', () => {
  it('puts each item in its phase column with stripe, key, title and label colors', () => {
    const { model, warnings } = buildBoardModel(
      input([
        item('a', { key: 'SHOP-482', title: 'Discounts', phase: 'Implementation', labels: ['backend', 'plain'] }),
        item('b', { key: 'SHOP-1', title: 'New one', phase: 'New' }),
        item('c', { key: 'SHOP-2', title: 'Review me', phase: 'review' }),
        item('d', { title: 'Other project', phase: 'New' }, 'web'),
        item('e', { title: 'Old', phase: 'New', archived: true }),
      ]),
    );
    expect(warnings).toEqual([]);
    expect(model.columns.map((c) => c.name)).toEqual(['New', 'Analysis', 'Implementation', 'Review', 'Bugfix', 'Done']);
    const col = (name: string) => model.columns.find((c) => c.name === name)!;
    expect(col('New').cards.map((c) => c.id)).toEqual(['web/d', 'shop/b']);
    expect(col('Review').cards.map((c) => c.key)).toEqual(['SHOP-2']);
    const card = col('Implementation').cards[0]!;
    expect(card).toEqual({
      id: 'shop/a',
      projectSlug: 'shop',
      projectName: 'Shop',
      color: '#F0883E',
      key: 'SHOP-482',
      title: 'Discounts',
      labels: [{ name: 'backend', color: '#58A6FF' }, { name: 'plain' }],
    });
    expect(col('New').cards[0]).not.toHaveProperty('color');
  });

  it('uses the theme kind for colors', () => {
    const { model } = buildBoardModel(input([item('a', { title: 'A', phase: 'New' })], { theme: 'light' }));
    expect(model.columns[0]!.cards[0]!.color).toBe('#BC4C00');
  });

  it('gives unknown and missing phases their own trailing columns, with warnings', () => {
    const { model, warnings } = buildBoardModel(
      input([
        item('a', { title: 'A', phase: 'QA' }),
        item('b', { title: 'B' }),
        item('c', { title: 'C', phase: 'qa' }),
        item('bad', undefined),
      ]),
    );
    const tail = model.columns.slice(6);
    expect(tail.map((c) => [c.id, c.name, c.unknown, c.cards.length])).toEqual([
      ['unknown:qa', 'QA', true, 2],
      ['unknown:', 'No phase', true, 1],
    ]);
    expect(warnings).toHaveLength(4);
    expect(warnings.some((w) => w.includes('"shop/bad" is not on the board'))).toBe(true);
    expect(phaseForColumn(defaultPhases(), 'unknown:qa')).toBeUndefined();
    expect(phaseForColumn(defaultPhases(), 'review')?.name).toBe('Review');
    expect(phaseForColumn(defaultPhases(), 'gone')).toBeUndefined();
  });
});
