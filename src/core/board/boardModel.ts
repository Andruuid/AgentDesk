// Kanban board model (S-10). Pure, no vscode import.
//
// Columns: one per configured phase (`resolvePhases`, S-06), in order.
// Cards: every non-archived work item from the catalog (front-matter only,
// performance rule 3), with the project color stripe (`paletteHex` for the
// current theme kind), key, title and labels with colors.
//
// Unknown phases: an item whose `phase` matches no configured phase (hand
// edit `phase: QA`, or a phase removed from the setting) or has none is NOT
// silently shown in the first column (that would misreport it). It goes to a
// trailing column per distinct value ("QA", "No phase"), marked `unknown`,
// and a warning is returned. Dragging it to a real column writes a valid
// phase; nothing can be dropped onto an unknown column.
//
// Invalid `item.md` files (no parsed front-matter) are left out with a
// warning: their phase cannot be written safely.
//
// S-11: cards also carry the branch, the count and providers of the item's
// non-archived sessions (catalog), the live dot (LiveStatusSource; nothing
// before S-21) and the "Move to Review?" hint (phaseHint.ts). The Done
// column (phase id or name "done") is marked so the filter can hide it.
//
// S-16: with `includeArchived`, archived items are cards too, in the column
// of their last `phase` (same rules as live items), flagged `archived: true`
// (greyed, not draggable, Restore). They come after the live cards of a column.

import type { BoardCard, BoardColumn, BoardLabel, BoardModel } from '../../shared/protocol/board';
import { findPhase, type Phase } from '../model/phases';
import type { LiveStatus } from '../session/liveStatus';
import type { SessionEntry } from '../vault/sessionRepo';
import { reviewHint } from './phaseHint';
import { paletteHex, type ColorTheme } from '../model/projectColors';
import { compareItems, type ItemEntry } from '../vault/itemRepo';
import { labelColor } from '../vault/labelRepo';
import type { Label } from '../vault/vaultConfig';
import type { ProjectEntry } from '../vault/vaultReader';

export const UNKNOWN_COLUMN_PREFIX = 'unknown:';
export const NO_PHASE_NAME = 'No phase';
export const DONE_PHASE = 'done';

export interface BoardInput {
  readonly phases: readonly Phase[];
  /** `catalog.allItems()`; archived items are skipped unless `includeArchived`. */
  readonly items: readonly ItemEntry[];
  /** S-16 "Show archived": archived items become (non-draggable) cards. Default false. */
  readonly includeArchived?: boolean;
  readonly project: (slug: string) => Pick<ProjectEntry, 'name' | 'project'> | undefined;
  readonly labels: readonly Label[];
  readonly theme: ColorTheme;
  /** `catalog.sessionsOfItem`; archived sessions are skipped here. Default: none. */
  readonly sessionsOf?: (itemId: string) => readonly SessionEntry[];
  /** Live status by session id (`ctx.liveStatus.statusOf`). Default: all idle. */
  readonly statusOf?: (sessionId: string) => LiveStatus | undefined;
}

export interface BuiltBoard {
  readonly model: BoardModel;
  readonly warnings: readonly string[];
}

export function buildBoardModel(input: BoardInput): BuiltBoard {
  const { phases, theme } = input;
  const warnings: string[] = [];
  const known = new Map<Phase, ItemEntry[]>(phases.map((p) => [p, []]));
  const unknown = new Map<string, { name: string; items: ItemEntry[] }>();

  for (const item of input.items) {
    if (item.archived && !input.includeArchived) continue;
    if (!item.item) {
      warnings.push(`Work item "${item.id}" is not on the board: ${item.warning ?? 'invalid front-matter'}`);
      continue;
    }
    const phase = findPhase(phases, item.phase);
    if (phase) {
      known.get(phase)!.push(item);
      continue;
    }
    const raw = item.phase?.trim() ?? '';
    const key = raw.toLowerCase().slice(0, 200); // column ids stay within the protocol's limit
    warnings.push(
      raw
        ? `Work item "${item.id}" has unknown phase "${raw}"; shown in its own column.`
        : `Work item "${item.id}" has no phase; shown in the "${NO_PHASE_NAME}" column.`,
    );
    const group = unknown.get(key);
    if (group) group.items.push(item);
    else unknown.set(key, { name: raw || NO_PHASE_NAME, items: [item] });
  }

  const toCard = (item: ItemEntry): BoardCard => cardOf(item, input);
  const done = findPhase(phases, DONE_PHASE);
  const columns: BoardColumn[] = phases.map((p) => ({
    id: p.id,
    name: p.name,
    ...optional('color', paletteHex(p.color, theme)),
    unknown: false,
    done: p === done,
    cards: known.get(p)!.sort(compareCards).map(toCard),
  }));
  for (const [key, group] of [...unknown].sort(([a], [b]) => compareUnknown(a, b))) {
    columns.push({
      id: `${UNKNOWN_COLUMN_PREFIX}${key}`,
      name: group.name,
      unknown: true,
      done: false,
      cards: group.items.sort(compareCards).map(toCard),
    });
  }
  return { model: { columns }, warnings };
}

/** The configured phase a drop on `columnId` means; undefined for unknown columns or stale ids. */
export function phaseForColumn(phases: readonly Phase[], columnId: string): Phase | undefined {
  if (columnId.startsWith(UNKNOWN_COLUMN_PREFIX)) return undefined;
  return phases.find((p) => p.id === columnId);
}

function cardOf(item: ItemEntry, input: BoardInput): BoardCard {
  const project = input.project(item.projectSlug);
  const labels: BoardLabel[] = (item.item?.labels ?? []).map((name) => ({
    name,
    ...optional('color', paletteHex(labelColor(input.labels, name), input.theme)),
  }));
  const sessions = (input.sessionsOf?.(item.id) ?? []).filter((s) => !s.archived);
  const statusOf = input.statusOf ?? (() => undefined);
  const live = liveOf(sessions.map((s) => statusOf(s.id)));
  const providers = [...new Set(sessions.map((s) => s.provider).filter((p): p is string => !!p))].sort();
  const suggest = reviewHint({
    phases: input.phases,
    phase: item.phase,
    phaseChangedAt: item.item?.phaseChangedAt,
    sessions,
    statusOf,
  });
  return {
    id: item.id,
    projectSlug: item.projectSlug,
    projectName: project?.name ?? item.projectSlug,
    ...optional('color', paletteHex(project?.project?.color, input.theme)),
    ...optional('key', item.key),
    title: item.title,
    labels,
    ...optional('branch', item.item?.branch?.trim() || undefined),
    sessionCount: sessions.length,
    providers,
    ...optional('live', live),
    ...optional('suggest', item.archived ? undefined : suggest && { columnId: suggest.id, phaseName: suggest.name }),
    ...optional('archived', item.archived ? (true as const) : undefined),
  };
}

function liveOf(statuses: readonly (LiveStatus | undefined)[]): LiveStatus | undefined {
  if (statuses.includes('needs-input')) return 'needs-input';
  return statuses.includes('running') ? 'running' : undefined;
}

/** Live cards first, then archived ones; each by key, then title. */
function compareCards(a: ItemEntry, b: ItemEntry): number {
  return Number(a.archived) - Number(b.archived) || compareItems(a, b);
}

/** "No phase" (empty key) last, the rest alphabetically. */
function compareUnknown(a: string, b: string): number {
  if (!a || !b) return a ? -1 : b ? 1 : 0;
  return a.localeCompare(b);
}

function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}
