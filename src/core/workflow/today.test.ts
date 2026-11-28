import { describe, expect, it } from 'vitest';
import { defaultPhases } from '../model/phases';
import type { LiveEntry } from '../session/statusBus';
import type { ItemEntry } from '../vault/itemRepo';
import type { SessionEntry } from '../vault/sessionRepo';
import { DAY_MS, buildToday, itemActivity, timeAgo, type TodayInput } from './today';

const NOW = Date.parse('2026-11-28T09:00:00.000Z');
const phases = defaultPhases();
const ago = (days: number): string => new Date(NOW - days * DAY_MS).toISOString();

function item(
  folder: string,
  phase: string,
  updatedDaysAgo: number | undefined,
  extra: Partial<ItemEntry> = {},
): ItemEntry {
  return {
    id: `shop/${folder}`,
    projectSlug: 'shop',
    folder,
    dir: `/v/projects/shop/items/${folder}`,
    file: `/v/projects/shop/items/${folder}/item.md`,
    key: undefined,
    title: folder,
    phase,
    archived: false,
    item: {
      title: folder,
      phase,
      labels: [],
      pinned: [],
      archived: false,
      ...(updatedDaysAgo === undefined ? {} : { updated: ago(updatedDaysAgo) }),
    },
    warning: undefined,
    ...extra,
  };
}

function session(id: string, itemId: string | undefined, updatedDaysAgo: number): SessionEntry {
  return {
    file: `/v/sessions/${id}.md`,
    dir: '/v/sessions',
    itemId,
    id,
    title: `Session ${id}`,
    titleSource: 'auto',
    provider: 'lm',
    model: undefined,
    status: 'idle',
    created: ago(updatedDaysAgo),
    updated: ago(updatedDaysAgo),
    archived: false,
    summary: undefined,
    filesTouched: [],
    warning: undefined,
  };
}

function live(sessionId: string, status: LiveEntry['status'], extra: Partial<LiveEntry> = {}): LiveEntry {
  return { sessionId, status, folder: 'shop', pid: 1, local: true, ...extra };
}

const input = (over: Partial<TodayInput>): TodayInput => ({
  items: [],
  sessions: [],
  live: [],
  phases,
  now: NOW,
  ...over,
});

describe('buildToday', () => {
  it('lists running and needs-input sessions from all windows, needs-input first', () => {
    const s = session('s1', 'shop/a', 10);
    const got = buildToday(
      input({
        sessions: [s],
        live: [live('s1', 'running'), live('s2', 'needs-input', { local: false, folder: 'other', title: 'Remote' })],
      }),
    );
    expect(got.live.map((l) => l.entry.sessionId)).toEqual(['s2', 's1']);
    expect(got.live[1]!.session).toBe(s);
    expect(got.live[1]!.itemId).toBe('shop/a');
    expect(got.live[0]!.session).toBeUndefined();
  });

  it('puts items updated 2 days ago under Recent, not 4 days ago', () => {
    const got = buildToday(input({ items: [item('two', 'New', 2), item('four', 'New', 4)] }));
    expect(got.recent.map((r) => r.item.folder)).toEqual(['two']);
    expect(got.stale).toEqual([]);
  });

  it('counts the latest session update as activity', () => {
    const got = buildToday(input({ items: [item('a', 'Review', 20)], sessions: [session('s', 'shop/a', 1)] }));
    expect(got.recent.map((r) => r.item.folder)).toEqual(['a']);
    expect(got.stale).toEqual([]);
  });

  it('marks Validating idle 8 days as stale, not Planning idle 30 days; oldest first', () => {
    const items = [
      item('val', 'Validating', 8),
      item('plan', 'Planning', 30),
      item('impl', 'implementing', 12),
      item('six', 'Validating', 6),
      item('done', 'Complete', 30),
    ];
    const got = buildToday(input({ items }));
    expect(got.stale.map((s) => s.item.folder)).toEqual(['impl', 'val']);
  });

  it('counts the older names (Implementation, Review, Bugfix) as stale phases, not New', () => {
    const items = [item('rev', 'Review', 8), item('new', 'New', 30), item('bug', 'Bugfix', 9)];
    expect(buildToday(input({ items })).stale.map((s) => s.item.folder)).toEqual(['bug', 'rev']);
  });

  it('uses phaseChangedAt and skips archived, live and undated items', () => {
    const changed = item('pc', 'Review', 30);
    const withPhase = { ...changed, item: { ...changed.item!, phaseChangedAt: ago(1) } };
    const undated = item('nodate', 'Review', undefined);
    const got = buildToday(
      input({
        items: [withPhase, item('arch', 'Review', 9, { archived: true }), item('busy', 'Review', 9), undated],
        live: [live('x', 'running', { workItem: 'shop/busy' })],
      }),
    );
    expect(got.recent.map((r) => r.item.folder)).toEqual(['pc']);
    expect(got.stale).toEqual([]);
    expect(itemActivity(undated, undefined)).toBeUndefined();
  });

  it('treats future timestamps as now', () => {
    const got = buildToday(input({ items: [item('f', 'Review', -2)] }));
    expect(got.recent[0]!.lastActivity).toBe(NOW);
  });
});

describe('timeAgo', () => {
  it('formats hours and days', () => {
    expect(timeAgo(NOW - 10_000, NOW)).toBe('just now');
    expect(timeAgo(NOW - 5 * 3600_000, NOW)).toBe('5 h ago');
    expect(timeAgo(NOW - DAY_MS, NOW)).toBe('1 day ago');
    expect(timeAgo(NOW - 8 * DAY_MS, NOW)).toBe('8 days ago');
  });
});
