// Today view model (S-17, build prompt 7.5). Pure, no vscode import.
//
// Three groups, all from the catalog (front-matter only) plus the live
// status entries of every window (S-21 `statusBus.all()`):
//
// - Live: sessions that are `running` or `needs-input` in any window;
//   needs-input first, then by title.
// - Recent: non-archived work items with activity in the last
//   RECENT_DAYS (3) days, newest first.
// - Stale: non-archived work items in the Implementing or Validating phase
//   (matched like `findPhase`: by id, name or alias, case-insensitive; the
//   older names Implementation and Review count too) with no
//   activity for STALE_DAYS (7) days or more, oldest first. An item with a
//   live session is never stale.
//
// Activity rule: the last activity of an item is the latest of its
// front-matter `updated`, `phaseChangedAt` and `created` (created only counts
// when nothing else is set) and the `updated` of every session of the item
// (archived sessions included). Unparseable timestamps are ignored; an item
// with no timestamp at all has unknown activity and is in neither Recent nor
// Stale. Timestamps in the future (clock skew between machines) count as now.

import { findPhase, type Phase } from '../model/phases';
import type { LiveEntry } from '../session/statusBus';
import type { ItemEntry } from '../vault/itemRepo';
import type { SessionEntry } from '../vault/sessionRepo';

export const DAY_MS = 24 * 60 * 60 * 1000;
export const RECENT_DAYS = 3;
export const STALE_DAYS = 7;
/** Phases (id, name or alias) whose items can go stale; the older names cover custom phase settings. */
export const STALE_PHASES: readonly string[] = ['implementing', 'validating', 'implementation', 'review'];

export interface TodayInput {
  /** All work items (archived ones are skipped). */
  readonly items: readonly ItemEntry[];
  /** All sessions; used for session activity and to resolve live entries to files. */
  readonly sessions: readonly SessionEntry[];
  /** Live entries from all windows. */
  readonly live: readonly LiveEntry[];
  readonly phases: readonly Phase[];
  /** Epoch ms. */
  readonly now: number;
}

export interface TodayLive {
  readonly entry: LiveEntry;
  /** The session's catalog entry; undefined while it has not been saved yet. */
  readonly session: SessionEntry | undefined;
  /** Work item id: from the live entry, else from the session's folder. */
  readonly itemId: string | undefined;
}

export interface TodayItem {
  readonly item: ItemEntry;
  /** Epoch ms of the last activity (see the activity rule above). */
  readonly lastActivity: number;
}

export interface TodayGroups {
  readonly live: readonly TodayLive[];
  readonly recent: readonly TodayItem[];
  readonly stale: readonly TodayItem[];
}

function time(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? undefined : t;
}

function latest(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
}

/** Latest session `updated` per work item id. */
function sessionActivity(sessions: readonly SessionEntry[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const s of sessions) {
    if (!s.itemId) continue;
    const t = time(s.updated) ?? time(s.created);
    if (t === undefined) continue;
    const prev = out.get(s.itemId);
    if (prev === undefined || t > prev) out.set(s.itemId, t);
  }
  return out;
}

/** Last activity of one item (see the activity rule); undefined when unknown. */
export function itemActivity(item: ItemEntry, latestSession: number | undefined): number | undefined {
  const fm = item.item;
  const own = latest(time(fm?.updated), time(fm?.phaseChangedAt)) ?? time(fm?.created);
  return latest(own, latestSession);
}

const byTitle = (a: string | undefined, b: string | undefined): number =>
  (a ?? '').localeCompare(b ?? '', undefined, { sensitivity: 'base' });

/** Builds the Today groups. Pure. */
export function buildToday(input: TodayInput): TodayGroups {
  const { now, phases } = input;
  const sessionsById = new Map<string, SessionEntry>();
  for (const s of input.sessions) if (!sessionsById.has(s.id)) sessionsById.set(s.id, s);

  const live: TodayLive[] = input.live
    .filter((e) => e.status === 'running' || e.status === 'needs-input')
    .map((entry) => {
      const session = sessionsById.get(entry.sessionId);
      return { entry, session, itemId: entry.workItem ?? session?.itemId };
    })
    .sort((a, b) => {
      if (a.entry.status !== b.entry.status) return a.entry.status === 'needs-input' ? -1 : 1;
      return byTitle(a.entry.title ?? a.session?.title, b.entry.title ?? b.session?.title);
    });
  const liveItems = new Set(live.map((l) => l.itemId).filter((id): id is string => !!id));

  const stalePhases = new Set(STALE_PHASES.map((p) => findPhase(phases, p)).filter((p): p is Phase => !!p));
  const perItem = sessionActivity(input.sessions);
  const recent: TodayItem[] = [];
  const stale: TodayItem[] = [];
  for (const item of input.items) {
    if (item.archived) continue;
    const activity = itemActivity(item, perItem.get(item.id));
    if (activity === undefined) continue;
    const lastActivity = Math.min(activity, now);
    const age = now - lastActivity;
    if (age <= RECENT_DAYS * DAY_MS) recent.push({ item, lastActivity });
    else if (
      age >= STALE_DAYS * DAY_MS &&
      !liveItems.has(item.id) &&
      stalePhases.has(findPhase(phases, item.phase) as Phase)
    ) {
      stale.push({ item, lastActivity });
    }
  }
  recent.sort((a, b) => b.lastActivity - a.lastActivity || byTitle(a.item.title, b.item.title));
  stale.sort((a, b) => a.lastActivity - b.lastActivity || byTitle(a.item.title, b.item.title));
  return { live, recent, stale };
}

/** "just now", "5 h ago", "1 day ago", "8 days ago" — for descriptions. */
export function timeAgo(lastActivity: number, now: number): string {
  const ms = Math.max(0, now - lastActivity);
  const days = Math.floor(ms / DAY_MS);
  if (days === 0) {
    const hours = Math.floor(ms / (60 * 60 * 1000));
    return hours === 0 ? 'just now' : `${hours} h ago`;
  }
  return days === 1 ? '1 day ago' : `${days} days ago`;
}
