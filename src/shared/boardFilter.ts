// Board filter (S-11). Pure and shared: the webview filters its model locally
// (no round trip per keystroke), the host validates and persists the filter
// in workspaceState so it is restored when the board is reopened.
//
// A card stays when it matches every set field:
// - project: its projectSlug
// - label: one of its labels (case-insensitive)
// - provider: one of its sessions' providers (`providers`, exact)
// - text: the TextMatcher (default: every whitespace-separated term occurs in
//   title, key, a label or the branch, case-insensitive). S-16 swaps in a
//   matcher backed by the search index; keep `filterColumns`' signature.
// Cards of the Done column are hidden unless `showDone` (the column stays a
// drop target and says how many it hides).

import { z } from 'zod';
import type { BoardCard, BoardColumn } from './protocol/board';

const value = z.string().min(1).max(500);

export const boardFilterSchema = z.strictObject({
  project: value.optional(),
  label: value.optional(),
  provider: value.optional(),
  text: z.string().max(500),
  showDone: z.boolean(),
});
export type BoardFilter = z.infer<typeof boardFilterSchema>;

export const EMPTY_FILTER: BoardFilter = { text: '', showDone: false };

/** A stored filter (workspaceState), or EMPTY_FILTER when missing or invalid. */
export function parseStoredFilter(raw: unknown): BoardFilter {
  const r = boardFilterSchema.safeParse(raw);
  return r.success ? r.data : EMPTY_FILTER;
}

/** Decides whether a card matches the free text (already trimmed, non-empty). */
export type TextMatcher = (card: BoardCard, text: string) => boolean;

export const matchCardText: TextMatcher = (card, text) => {
  const hay = [card.title, card.key ?? '', card.branch ?? '', ...card.labels.map((l) => l.name)]
    .join('\n')
    .toLowerCase();
  return text
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((term) => hay.includes(term));
};

export interface FilteredColumn extends BoardColumn {
  /** Cards of a Done column hidden by `showDone: false` (before the other filters). */
  readonly hiddenDone: number;
}

export function cardMatches(card: BoardCard, filter: BoardFilter, matchText: TextMatcher = matchCardText): boolean {
  if (filter.project && card.projectSlug !== filter.project) return false;
  if (filter.label) {
    const label = filter.label.toLowerCase();
    if (!card.labels.some((l) => l.name.toLowerCase() === label)) return false;
  }
  if (filter.provider && !card.providers.includes(filter.provider)) return false;
  const text = filter.text.trim();
  return !text || matchText(card, text);
}

/** The columns with only matching cards. Column order and identity of unchanged columns are kept. */
export function filterColumns(
  columns: readonly BoardColumn[],
  filter: BoardFilter,
  matchText: TextMatcher = matchCardText,
): FilteredColumn[] {
  return columns.map((column) => {
    if (column.done && !filter.showDone) return { ...column, cards: [], hiddenDone: column.cards.length };
    const cards = column.cards.filter((c) => cardMatches(c, filter, matchText));
    return { ...column, cards: cards.length === column.cards.length ? column.cards : cards, hiddenDone: 0 };
  });
}

export function isFilterActive(filter: BoardFilter): boolean {
  return Boolean(filter.project || filter.label || filter.provider || filter.text.trim());
}

export interface FilterOptions {
  readonly projects: readonly { readonly slug: string; readonly name: string }[];
  readonly labels: readonly string[];
  readonly providers: readonly string[];
}

/**
 * Choices for the filter bar, from all cards (unfiltered). A value that is
 * selected but no longer on any card stays in the list, so the selection
 * stays visible and can be cleared.
 */
export function filterOptions(columns: readonly BoardColumn[], filter: BoardFilter = EMPTY_FILTER): FilterOptions {
  const projects = new Map<string, string>();
  const labels = new Map<string, string>();
  const providers = new Set<string>();
  for (const column of columns) {
    for (const card of column.cards) {
      projects.set(card.projectSlug, card.projectName);
      for (const l of card.labels) if (!labels.has(l.name.toLowerCase())) labels.set(l.name.toLowerCase(), l.name);
      for (const p of card.providers) providers.add(p);
    }
  }
  if (filter.project && !projects.has(filter.project)) projects.set(filter.project, filter.project);
  if (filter.label && !labels.has(filter.label.toLowerCase())) labels.set(filter.label.toLowerCase(), filter.label);
  if (filter.provider) providers.add(filter.provider);
  const byText = (a: string, b: string): number => a.localeCompare(b, undefined, { sensitivity: 'base' });
  return {
    projects: [...projects].map(([slug, name]) => ({ slug, name })).sort((a, b) => byText(a.name, b.name)),
    labels: [...labels.values()].sort(byText),
    providers: [...providers].sort(byText),
  };
}
