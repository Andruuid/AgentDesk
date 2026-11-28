import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DiskSession } from '../sessions/types';
import { BoardStore } from './boardStore';

const s = (id: string, cwd: string, updated: string): DiskSession => ({
  provider: 'claude',
  id,
  title: id,
  cwd,
  updated,
  path: `/${id}.jsonl`,
});

describe('BoardStore: projects on the board', () => {
  it('shows nothing until projects are picked; a session moved to a project brings it in', async () => {
    const file = join(await mkdtemp(join(tmpdir(), 'adm-')), 'board.json');
    const store = new BoardStore(file);
    await store.load();
    const sessions = [s('a', 'C:\\code\\shop', '2026-11-02'), s('b', 'C:\\code\\blog', '2026-11-01')];
    expect(store.model(sessions)).toEqual({ cards: [], projects: [] });
    expect(store.summaries(sessions).map((p) => [p.name, p.sessions, p.included])).toEqual([
      ['shop', 1, false],
      ['blog', 1, false],
    ]);

    await store.setIncluded(['shop']);
    expect(store.model(sessions).cards.map((c) => c.key)).toEqual(['claude:a']);

    await store.setProject('claude:b', 'Side work');
    const m = store.model(sessions);
    expect(m.projects).toEqual(['shop', 'Side work']);
    expect(m.cards.map((c) => [c.key, c.project])).toEqual([
      ['claude:a', 'shop'],
      ['claude:b', 'Side work'],
    ]);

    const again = new BoardStore(file);
    await again.load();
    expect(again.model(sessions).projects).toEqual(['shop', 'Side work']);
  });
});
