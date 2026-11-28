// One search over the index (S-32): FTS hits (ftsStore.ts) and fuzzy name
// hits (nameIndex.ts) merged per document without duplicates, ranked by
// relevance and recency, grouped by type. Runs in the index worker. No
// vscode import.
//
// Ranking: each source's score is normalized to 0..1 within the query (FTS:
// bm25 relative to the best FTS hit; names: relative to the best name hit);
// a document's relevance is the better of the two, plus a small bonus when
// both found it. `score = 0.85 * relevance + 0.15 * recency`, recency =
// 1 / (1 + age in days / 30). Equal matches therefore come newest first.
//
// S-34: the query may carry filters (queryParser.ts). FTS hits are filtered
// in SQL, fuzzy name hits afterwards (`filterDocs`). A filters-only query
// (no text) lists the matching documents by recency. Without `in:archive`,
// archived content keeps its place in the results but its score is
// multiplied by ARCHIVED_FACTOR, so it ranks below comparable live content;
// with it, only archived content is returned.

import type { DocKind, RowKind } from './indexDocuments';
import type { FtsStore } from './ftsStore';
import type { NameIndex } from './nameIndex';
import { hasFilters, parseQuery, type ParsedQuery } from './queryParser';

export type HitType = Exclude<DocKind, 'project'>;

export interface SearchHit {
  readonly type: HitType;
  readonly file: string;
  readonly title: string;
  readonly updated: string;
  readonly archived: boolean;
  /** Best-matching row (`-1` = title; sessions: the turn). */
  readonly turn: number;
  readonly kind: RowKind;
  /** A short excerpt around the match, single line; '' for name-only hits. */
  readonly snippet: string;
  /** Higher is better. */
  readonly score: number;
  /** Found by the name index (fuzzy) and/or the FTS index. */
  readonly via: 'fts' | 'name' | 'both';
  readonly sessionId?: string;
  /** Items and context files: the item; sessions: the item they belong to. */
  readonly itemId?: string;
  readonly projectSlug?: string;
  readonly key?: string;
  readonly labels?: readonly string[];
  /** Context files: the path inside `context/`. */
  readonly name?: string;
}

const RECENCY_WEIGHT = 0.15;
const BOTH_BONUS = 0.1;
const DAY_MS = 86_400_000;
/** Archived content (outside `in:archive`) ranks lower. */
export const ARCHIVED_FACTOR = 0.6;

export function recency(updated: string, now: number): number {
  const t = Date.parse(updated);
  if (Number.isNaN(t)) return 0;
  return 1 / (1 + Math.max(0, now - t) / DAY_MS / 30);
}

/** Searches FTS and names; at most `limitPerType` hits per type, each type best first. */
export function searchAll(
  store: Pick<FtsStore, 'searchFts' | 'docInfo' | 'recentDocs' | 'filterDocs'>,
  names: Pick<NameIndex, 'search'> | undefined,
  query: string | ParsedQuery,
  options: { readonly limitPerType?: number; readonly now?: number } = {},
): SearchHit[] {
  const limit = options.limitPerType ?? 20;
  const now = options.now ?? Date.now();
  const { text, filters } = typeof query === 'string' ? parseQuery(query) : query;
  const filtered = hasFilters(filters);
  if (!text.trim() && !filtered) return [];
  const fts = text.trim() ? store.searchFts(text, limit * 2, filters) : store.recentDocs(filters, limit * 2);
  let named = text.trim() ? (names?.search(text, limit * 4) ?? []) : [];
  if (filtered && named.length) {
    const keep = store.filterDocs(
      named.map((h) => h.doc),
      filters,
    );
    named = named.filter((h) => keep.has(h.doc));
  }

  const bestFts = Math.max(1e-9, ...fts.map((h) => -h.score));
  const bestName = Math.max(1e-9, ...named.map((h) => h.score));
  const byDoc = new Map<number, { fts?: (typeof fts)[number]; rel: number; via: SearchHit['via'] }>();
  for (const h of fts) {
    if (h.kind === 'project') continue;
    byDoc.set(h.doc, { fts: h, rel: Math.max(0, -h.score) / bestFts, via: 'fts' });
  }
  for (const h of named) {
    const rel = h.score / bestName;
    const prev = byDoc.get(h.doc);
    if (prev) {
      prev.rel = Math.min(1 + BOTH_BONUS, Math.max(prev.rel, rel) + BOTH_BONUS);
      prev.via = 'both';
    } else byDoc.set(h.doc, { rel, via: 'name' });
  }

  const out: SearchHit[] = [];
  for (const [doc, m] of byDoc) {
    const info = store.docInfo(doc);
    if (!info || info.kind === 'project') continue;
    const base = (1 - RECENCY_WEIGHT) * m.rel + RECENCY_WEIGHT * recency(info.updated, now);
    const score = info.archived && !filters.archivedOnly ? base * ARCHIVED_FACTOR : base;
    out.push({
      type: info.kind,
      file: info.file,
      title: info.title,
      updated: info.updated,
      archived: info.archived,
      turn: m.fts?.turn ?? -1,
      kind: m.fts?.rowKind ?? 'title',
      snippet: m.fts?.snippet ?? '',
      score,
      via: m.via,
      sessionId: info.sessionId,
      itemId: info.itemId,
      projectSlug: info.projectSlug,
      key: info.key,
      labels: info.labels,
      name: info.name,
    });
  }
  out.sort((a, b) => b.score - a.score || b.updated.localeCompare(a.updated));
  const perType = new Map<HitType, number>();
  return out.filter((h) => {
    const n = (perType.get(h.type) ?? 0) + 1;
    perType.set(h.type, n);
    return n <= limit;
  });
}
