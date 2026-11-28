import { describe, expect, it } from 'vitest';
import { defaultPhases } from '../model/phases';
import type { LiveStatus } from '../session/liveStatus';
import type { ItemEntry } from '../vault/itemRepo';
import type { SessionEntry } from '../vault/sessionRepo';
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
        item('c', { key: 'SHOP-2', title: 'Review me', phase: 'validating' }),
        item('d', { title: 'Other project', phase: 'Planning' }, 'web'),
        item('e', { title: 'Old', phase: 'New', archived: true }),
      ]),
    );
    expect(warnings).toEqual([]);
    expect(model.columns.map((c) => c.name)).toEqual(['Planning', 'Implementing', 'Validating', 'Complete']);
    const col = (name: string) => model.columns.find((c) => c.name === name)!;
    expect(col('Planning').cards.map((c) => c.id)).toEqual(['web/d', 'shop/b']);
    expect(col('Validating').cards.map((c) => c.key)).toEqual(['SHOP-2']);
    const card = col('Implementing').cards[0]!;
    expect(card).toEqual({
      id: 'shop/a',
      projectSlug: 'shop',
      projectName: 'Shop',
      color: '#F0883E',
      key: 'SHOP-482',
      title: 'Discounts',
      labels: [{ name: 'backend', color: '#58A6FF' }, { name: 'plain' }],
      sessionCount: 0,
    });
    expect(model.columns.map((c) => c.done)).toEqual([false, false, false, true]);
    expect(col('Planning').cards[0]).not.toHaveProperty('color');
  });

  it('puts items with the older default phase names in the matching new column, without warnings', () => {
    const olds = ['New', 'Analysis', 'Implementation', 'Bugfix', 'Review', 'done'];
    const { model, warnings } = buildBoardModel(input(olds.map((phase, i) => item(`i${i}`, { title: phase, phase }))));
    expect(warnings).toEqual([]);
    expect(model.columns.map((c) => [c.name, c.cards.map((x) => x.title).sort()])).toEqual([
      ['Planning', ['Analysis', 'New']],
      ['Implementing', ['Bugfix', 'Implementation']],
      ['Validating', ['Review']],
      ['Complete', ['done']],
    ]);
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
    const tail = model.columns.slice(4);
    expect(tail.map((c) => [c.id, c.name, c.unknown, c.cards.length])).toEqual([
      ['unknown:qa', 'QA', true, 2],
      ['unknown:', 'No phase', true, 1],
    ]);
    expect(warnings).toHaveLength(4);
    expect(warnings.some((w) => w.includes('"shop/bad" is not on the board'))).toBe(true);
    expect(phaseForColumn(defaultPhases(), 'unknown:qa')).toBeUndefined();
    expect(phaseForColumn(defaultPhases(), 'validating')?.name).toBe('Validating');
    expect(phaseForColumn(defaultPhases(), 'gone')).toBeUndefined();
  });

  it('shows branch, session count and the live dot from catalog and live status', () => {
    const sessions: Record<string, SessionEntry[]> = {
      'shop/a': [
        session('s1', { provider: 'claude-code' }),
        session('s2', { provider: 'copilot' }),
        session('old', { provider: 'echo', archived: true }),
      ],
      'shop/b': [session('s3', { provider: 'copilot' })],
    };
    const live: Record<string, LiveStatus> = { s1: 'running', s3: 'running' };
    const build = (status: Record<string, LiveStatus>) => {
      const cards = buildBoardModel(
        input(
          [
            item('a', { key: 'SHOP-482', title: 'A', phase: 'Implementation', branch: ' feature/shop-482 ' }),
            item('b', { title: 'B', phase: 'New' }),
          ],
          { sessionsOf: (id) => sessions[id] ?? [], statusOf: (id) => status[id] },
        ),
      ).model.columns.flatMap((c) => c.cards);
      return { a: cards.find((c) => c.id === 'shop/a')!, b: cards.find((c) => c.id === 'shop/b')! };
    };
    const { a, b } = build(live);
    expect(a).toMatchObject({ branch: 'feature/shop-482', sessionCount: 2 });
    expect(a).not.toHaveProperty('providers');
    expect(a.live).toBe('running');
    expect(b.live).toBe('running');
    expect(build({ ...live, s2: 'needs-input' }).a.live).toBe('needs-input');
    const idle = build({}).a;
    expect(idle).not.toHaveProperty('live');
    expect(idle).not.toHaveProperty('suggest'); // no files touched
  });

  it('suggests Validating for an idle Implementing item with files touched since the phase change', () => {
    const touched = [session('s1', { filesTouched: ['src/a.ts'], updated: '2026-11-02T00:00:00Z' })];
    const card = (status?: LiveStatus) =>
      buildBoardModel(
        input([item('a', { title: 'A', phase: 'Implementation', phaseChangedAt: '2026-11-01T00:00:00Z' })], {
          sessionsOf: () => touched,
          statusOf: () => status,
        }),
      ).model.columns.find((c) => c.id === 'implementing')!.cards[0]!;
    expect(card().suggest).toEqual({ columnId: 'validating', phaseName: 'Validating' });
    expect(card('running')).not.toHaveProperty('suggest');
  });
});

describe('buildBoardModel: archived items (S-16)', () => {
  const items = [
    item('a', { key: 'SHOP-1', title: 'Live', phase: 'Implementation' }),
    item('z', { key: 'SHOP-0', title: 'Gone', phase: 'Implementation', archived: true, updated: '2020-01-01' }),
    item('d', { key: 'SHOP-2', title: 'Shipped', phase: 'Done', archived: true }),
  ];
  const col = (model: { columns: { id: string; cards: { id: string }[] }[] }, id: string) =>
    model.columns.find((c) => c.id === id)!.cards;

  it('leaves archived items out unless includeArchived', () => {
    const { model } = buildBoardModel(input(items));
    expect(col(model, 'implementing').map((c) => c.id)).toEqual(['shop/a']);
    expect(col(model, 'complete')).toEqual([]);
  });

  it('with includeArchived puts them in their last phase column, after live cards, flagged archived', () => {
    const { model, warnings } = buildBoardModel(input(items, { includeArchived: true }));
    expect(warnings).toEqual([]);
    const impl = model.columns.find((c) => c.id === 'implementing')!.cards;
    expect(impl.map((c) => c.id)).toEqual(['shop/a', 'shop/z']);
    expect(impl[0]).not.toHaveProperty('archived');
    expect(impl[1]).toMatchObject({ archived: true, title: 'Gone' });
    expect(impl[1]).not.toHaveProperty('suggest');
    expect(col(model, 'complete').map((c) => c.id)).toEqual(['shop/d']);
  });
});

function session(id: string, over: Partial<SessionEntry> = {}): SessionEntry {
  return {
    file: `/v/s/${id}.md`,
    dir: '/v/s',
    itemId: 'shop/a',
    id,
    title: id,
    titleSource: 'auto',
    provider: undefined,
    model: undefined,
    status: 'idle',
    created: '2026-11-01T00:00:00Z',
    updated: '2026-11-01T00:00:00Z',
    archived: false,
    summary: undefined,
    filesTouched: [],
    warning: undefined,
    ...over,
  };
}
