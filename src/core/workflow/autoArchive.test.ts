import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultPhases } from '../model/phases';
import type { ItemEntry } from '../vault/itemRepo';
import type { SessionEntry } from '../vault/sessionRepo';
import { SharedLock } from '../vault/sharedLock';
import {
  DAY_MS,
  autoArchiveCandidates,
  donePhase,
  isDue,
  readLastRunFile,
  resolveAutoArchiveDays,
  runAutoArchive,
  sessionArchiveCandidates,
  writeLastRunFile,
  type AutoArchiveRunner,
} from './autoArchive';

const NOW = Date.parse('2026-11-28T09:00:00.000Z');
const phases = defaultPhases();

function item(folder: string, phase: string, daysInPhase: number, extra: Partial<ItemEntry> = {}): ItemEntry {
  const phaseChangedAt = new Date(NOW - daysInPhase * DAY_MS).toISOString();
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
    item: { title: folder, phase, phaseChangedAt, labels: [], pinned: [], archived: false },
    warning: undefined,
    ...extra,
  };
}

describe('autoArchiveCandidates', () => {
  it('takes items in Complete for 15 days, not 13 (older "Done"/"done" count as Complete); 0 disables', () => {
    const items = [
      item('a', 'Done', 15),
      item('b', 'Complete', 13),
      item('c', 'Review', 30),
      item('d', 'done', 20),
      item('e', 'complete', 16),
    ];
    const opts = { days: 14, phases, now: NOW };
    expect(autoArchiveCandidates(items, opts).map((i) => i.folder)).toEqual(['d', 'e', 'a']);
    expect(autoArchiveCandidates(items, { ...opts, days: 0 })).toEqual([]);
  });

  it('skips archived, invalid, blocked items and items without phaseChangedAt', () => {
    const noDate = item('n', 'Done', 30);
    const items = [
      item('x', 'Done', 30, { archived: true }),
      item('y', 'Done', 30, { warning: 'bad' }),
      item('z', 'Done', 30),
      { ...noDate, item: { ...noDate.item!, phaseChangedAt: undefined } },
    ];
    const got = autoArchiveCandidates(items, { days: 14, phases, now: NOW, isBlocked: (i) => i.folder === 'z' });
    expect(got).toEqual([]);
  });

  it('the finished phase is Complete (or a custom Done), else the last one', () => {
    expect(donePhase(phases)?.name).toBe('Complete');
    expect(
      donePhase([
        { id: 'done', name: 'Done' },
        { id: 'later', name: 'Later' },
      ])?.name,
    ).toBe('Done');
    expect(
      donePhase([
        { id: 'a', name: 'A' },
        { id: 'shipped', name: 'Shipped' },
      ])?.name,
    ).toBe('Shipped');
  });

  it('reads the setting defensively', () => {
    expect(resolveAutoArchiveDays(undefined)).toBe(14);
    expect(resolveAutoArchiveDays(-3)).toBe(14);
    expect(resolveAutoArchiveDays(0)).toBe(0);
    expect(resolveAutoArchiveDays(7.9)).toBe(7);
  });

  it('is due once a day', () => {
    expect(isDue(undefined, NOW)).toBe(true);
    expect(isDue(NOW - DAY_MS + 1, NOW)).toBe(false);
    expect(isDue(NOW - DAY_MS, NOW)).toBe(true);
    expect(isDue(NOW + DAY_MS, NOW)).toBe(true); // clock went back
  });
});

function session(name: string, status: string, daysIdle: number, extra: Partial<SessionEntry> = {}): SessionEntry {
  return {
    file: `/v/inbox/sessions/${name}.md`,
    dir: '/v/inbox/sessions',
    itemId: undefined,
    id: name,
    title: name,
    titleSource: 'auto',
    provider: undefined,
    model: undefined,
    status,
    created: new Date(NOW - 100 * DAY_MS).toISOString(),
    updated: new Date(NOW - daysIdle * DAY_MS).toISOString(),
    archived: false,
    summary: undefined,
    filesTouched: [],
    warning: undefined,
    ...extra,
  };
}

describe('sessionArchiveCandidates', () => {
  it('takes done sessions idle for more than `days`, oldest first; never idle/archived/invalid/blocked; 0 disables', () => {
    const sessions = [
      session('a', 'done', 15),
      session('b', 'done', 13),
      session('c', 'idle', 40),
      session('d', 'done', 30),
      session('e', 'done', 30, { archived: true }),
      session('f', 'done', 30, { warning: 'bad' }),
      session('g', 'done', 30),
      session('h', 'done', 0, { updated: '', created: new Date(NOW - 20 * DAY_MS).toISOString() }),
    ];
    const opts = { days: 14, now: NOW, isBlocked: (s: SessionEntry) => s.id === 'g' };
    expect(sessionArchiveCandidates(sessions, opts).map((s) => s.id)).toEqual(['d', 'h', 'a']);
    expect(sessionArchiveCandidates(sessions, { ...opts, days: 0 })).toEqual([]);
  });
});

describe('runAutoArchive', () => {
  let tmp: string;
  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-autoarchive-'));
  });
  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  function window(archivedLog: string[], candidates: () => ItemEntry[]): AutoArchiveRunner<string> {
    const stateFile = path.join(tmp, 'runtime', 'auto-archive.json');
    return {
      lock: new SharedLock(path.join(tmp, 'runtime', 'vault.lock'), { pollMs: 2 }),
      readLastRun: () => readLastRunFile(stateFile),
      writeLastRun: (ms) => writeLastRunFile(stateFile, ms),
      candidates,
      archive: async (i) => {
        await new Promise((r) => setTimeout(r, 5));
        archivedLog.push(i.id);
        return i.id;
      },
      now: () => NOW,
    };
  }

  it('of two windows due at the same time only one archives; the next day it runs again', async () => {
    const log: string[] = [];
    const items = [item('a', 'Done', 15), item('b', 'Done', 13)];
    const pick = (): ItemEntry[] => autoArchiveCandidates(items, { days: 14, phases, now: NOW });
    const [w1, w2] = [window(log, pick), window(log, pick)];
    const runs = await Promise.all([runAutoArchive(w1), runAutoArchive(w2)]);
    expect(runs.filter((r) => r.ran)).toHaveLength(1);
    expect(log).toEqual(['shop/a']);
    expect(runs.find((r) => r.ran)?.archived).toEqual(['shop/a']);

    expect((await runAutoArchive(w1)).ran).toBe(false);
    expect((await runAutoArchive({ ...w1, now: () => NOW + DAY_MS })).ran).toBe(true);
    expect((await runAutoArchive(w2, true)).ran).toBe(true); // "Run Auto-Archive Now"
  });

  it('collects failures and still records the run', async () => {
    const w = window([], () => [item('a', 'Done', 20)]);
    const run = await runAutoArchive({ ...w, archive: () => Promise.reject(new Error('EBUSY')) });
    expect(run.ran).toBe(true);
    expect(run.failed.map((f) => f.item.id)).toEqual(['shop/a']);
    expect(await w.readLastRun()).toBe(NOW);
  });
});
