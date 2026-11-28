// Auto-archive (S-15). No vscode import.
//
// Work items in the Complete phase (formerly Done) longer than `agentdesk.autoArchiveDays`
// (default 14; 0 = off), measured from `phaseChangedAt`, are archived once a
// day. Decision (`autoArchiveCandidates`, `isDue`) is pure; `runAutoArchive`
// runs it under the cross-window vault lock and re-reads the last-run time
// inside the lock, so of several windows only the first one in a day archives.
// The last-run time lives outside the vault (`<globalStorage>/runtime/
// auto-archive.json`), written with atomicWrite.

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { DONE_PHASES, findAnyPhase, findPhase, type Phase } from '../model/phases';
import { atomicWrite } from '../vault/atomicWrite';
import type { ItemEntry } from '../vault/itemRepo';

export const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_AUTO_ARCHIVE_DAYS = 14;
export const AUTO_ARCHIVE_STATE_FILE = 'auto-archive.json';

/** The finished phase: Complete (or Done, also by alias), else the last configured phase. */
export function donePhase(phases: readonly Phase[]): Phase | undefined {
  return findAnyPhase(phases, DONE_PHASES) ?? phases[phases.length - 1];
}

/** `agentdesk.autoArchiveDays` as a whole number ≥ 0; anything invalid gives the default. */
export function resolveAutoArchiveDays(setting: unknown): number {
  if (typeof setting !== 'number' || !Number.isFinite(setting) || setting < 0) return DEFAULT_AUTO_ARCHIVE_DAYS;
  return Math.floor(setting);
}

export interface CandidateOptions {
  /** 0 disables auto-archive. */
  readonly days: number;
  readonly phases: readonly Phase[];
  readonly now: number;
  /** Items to leave alone (a live session). */
  readonly isBlocked?: (item: ItemEntry) => boolean;
}

/** Items in the finished phase for longer than `days` (by `phaseChangedAt`), oldest first. Pure. */
export function autoArchiveCandidates(items: readonly ItemEntry[], opts: CandidateOptions): ItemEntry[] {
  if (opts.days <= 0) return [];
  const done = donePhase(opts.phases);
  if (!done) return [];
  const limit = opts.days * DAY_MS;
  const out: { item: ItemEntry; since: number }[] = [];
  for (const item of items) {
    if (item.archived || item.warning || !item.item) continue;
    if (findPhase(opts.phases, item.phase) !== done) continue;
    const since = Date.parse(item.item.phaseChangedAt ?? '');
    if (Number.isNaN(since) || opts.now - since <= limit) continue;
    if (opts.isBlocked?.(item)) continue;
    out.push({ item, since });
  }
  return out.sort((a, b) => a.since - b.since).map((x) => x.item);
}

/** True when the job has not run in the last `intervalMs`. A last run in the future (clock change) counts as due. */
export function isDue(lastRun: number | undefined, now: number, intervalMs = DAY_MS): boolean {
  return lastRun === undefined || now - lastRun >= intervalMs || lastRun > now;
}

export interface AutoArchiveRunner<T> {
  readonly lock: { withLock<R>(fn: () => Promise<R>): Promise<R> };
  readLastRun(): Promise<number | undefined>;
  writeLastRun(ms: number): Promise<void>;
  /** Current candidates (called inside the lock). */
  candidates(): readonly ItemEntry[] | Promise<readonly ItemEntry[]>;
  /** Archives one item; the caller's lock is already held. */
  archive(item: ItemEntry): Promise<T>;
  now(): number;
}

export interface AutoArchiveRun<T> {
  /** False when it was not due (or another window ran it first). */
  readonly ran: boolean;
  readonly archived: readonly T[];
  readonly failed: readonly { readonly item: ItemEntry; readonly error: unknown }[];
}

/** Runs the daily job once if due. `force` ignores the last-run time (command "Run Auto-Archive Now"). */
export async function runAutoArchive<T>(runner: AutoArchiveRunner<T>, force = false): Promise<AutoArchiveRun<T>> {
  const skipped: AutoArchiveRun<T> = { ran: false, archived: [], failed: [] };
  if (!force && !isDue(await runner.readLastRun(), runner.now())) return skipped;
  return runner.lock.withLock(async () => {
    // Re-check inside the lock: another window may have run it meanwhile.
    if (!force && !isDue(await runner.readLastRun(), runner.now())) return skipped;
    const archived: T[] = [];
    const failed: { item: ItemEntry; error: unknown }[] = [];
    for (const item of await runner.candidates()) {
      try {
        archived.push(await runner.archive(item));
      } catch (error) {
        failed.push({ item, error });
      }
    }
    await runner.writeLastRun(runner.now());
    return { ran: true, archived, failed };
  });
}

/** Last-run time from the state file; undefined when missing or unreadable. */
export async function readLastRunFile(file: string): Promise<number | undefined> {
  try {
    const data = JSON.parse(await fs.readFile(file, 'utf8')) as { lastRun?: unknown };
    const ms = typeof data.lastRun === 'string' ? Date.parse(data.lastRun) : NaN;
    return Number.isNaN(ms) ? undefined : ms;
  } catch {
    return undefined;
  }
}

export async function writeLastRunFile(file: string, ms: number): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await atomicWrite(file, `${JSON.stringify({ lastRun: new Date(ms).toISOString() })}\n`);
}
