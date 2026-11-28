// Matching a parsed query (queryParser.ts) against catalog metadata, S-34.
// Pure, no vscode import. The tree filter uses it (and the board search,
// S-16, can); the index applies the same rules in SQL (ftsStore.ts
// `filterClause`), so both agree on what a filter means.

import type { CatalogReader } from '../vault/catalog';
import type { ItemEntry } from '../vault/itemRepo';
import { pathKey, type SessionEntry } from '../vault/sessionRepo';
import { nextDay, type ParsedQuery, type SearchFilters } from './queryParser';
import type { SearchHit } from './searchQuery';

/** What a filter looks at in one work item, session or context file. */
export interface FilterTarget {
  readonly kind: 'item' | 'session' | 'context';
  /** The item's project (sessions/context: their item's); undefined for Inbox sessions. */
  readonly projectSlug?: string;
  readonly projectName?: string;
  readonly labels?: readonly string[];
  readonly phase?: string;
  readonly key?: string;
  /** Sessions only. */
  readonly provider?: string;
  readonly archived: boolean;
  /** ISO timestamp; '' when unknown. */
  readonly updated: string;
}

export function matchesFilters(t: FilterTarget, f: SearchFilters): boolean {
  if (f.archivedOnly && !t.archived) return false;
  if (f.projects) {
    const slug = t.projectSlug?.toLowerCase();
    const name = t.projectName?.toLowerCase();
    if (!slug || !f.projects.some((p) => slug.startsWith(p) || name?.startsWith(p))) return false;
  }
  if (f.labels) {
    const have = new Set((t.labels ?? []).map((l) => l.toLowerCase()));
    if (!f.labels.every((l) => have.has(l))) return false;
  }
  if (f.phases) {
    const phase = t.phase?.toLowerCase();
    if (!phase || !f.phases.some((p) => phase.includes(p))) return false;
  }
  if (f.keys) {
    const key = t.key?.toUpperCase();
    if (!key || !f.keys.includes(key)) return false;
  }
  if (f.providers) {
    if (t.kind !== 'session' || !t.provider || !f.providers.includes(t.provider.toLowerCase())) return false;
  }
  if (f.before && !(t.updated && t.updated < f.before)) return false;
  if (f.after && !(t.updated && t.updated >= nextDay(f.after))) return false;
  return true;
}

/** Every word of `text` occurs in one of `fields` (case-insensitive substring). Empty text matches. */
export function matchesText(text: string, fields: readonly (string | undefined)[]): boolean {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu);
  if (!words) return true;
  const hay = fields
    .filter((f): f is string => !!f)
    .join('\n')
    .toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** What the tree filter shows (S-34): matching items and sessions plus the path to them. */
export interface CatalogMatch {
  /** Items to show (they matched, or one of their sessions did). */
  readonly items: ReadonlySet<string>;
  /** Items that matched themselves: all their sessions show. */
  readonly wholeItems: ReadonlySet<string>;
  /** pathKeys of sessions that matched. */
  readonly sessions: ReadonlySet<string>;
  /** Project slugs with a live match. */
  readonly projects: ReadonlySet<string>;
  /** Project slugs with an archived match. */
  readonly archivedProjects: ReadonlySet<string>;
  readonly inbox: boolean;
  readonly archivedInbox: boolean;
}

type Catalogish = Pick<
  CatalogReader,
  'allItems' | 'allSessions' | 'item' | 'project' | 'archivedProject' | 'sessionByFile'
>;

/**
 * Matches `query` against the catalog: items by key, title, labels, branch,
 * phase and project name; sessions by title and summary (and their item's
 * metadata for the filters). `hits` (optional, from the index with the same
 * query) add full-text matches: a session hit shows that session, an item or
 * context-file hit its item.
 */
export function matchCatalog(c: Catalogish, query: ParsedQuery, hits: readonly SearchHit[] = []): CatalogMatch {
  const { text, filters } = query;
  const items = new Set<string>();
  const wholeItems = new Set<string>();
  const found = new Map<string, SessionEntry>();
  const projectName = (slug: string): string | undefined => c.project(slug)?.name ?? c.archivedProject(slug)?.name;

  for (const item of c.allItems()) {
    if (!matchesFilters(itemTarget(item, projectName(item.projectSlug)), filters)) continue;
    const fm = item.item;
    if (
      !matchesText(text, [
        item.key,
        item.title,
        fm?.labels?.join(' '),
        fm?.branch,
        item.phase,
        projectName(item.projectSlug),
      ])
    )
      continue;
    items.add(item.id);
    wholeItems.add(item.id);
  }
  for (const s of c.allSessions()) {
    const item = s.itemId ? c.item(s.itemId) : undefined;
    if (!matchesFilters(sessionTarget(s, item, item && projectName(item.projectSlug)), filters)) continue;
    if (!matchesText(text, [s.title, s.summary])) continue;
    found.set(pathKey(s.file), s);
  }
  for (const h of hits) {
    if (h.type === 'session') {
      const s = c.sessionByFile(h.file);
      if (s) found.set(pathKey(s.file), s);
    } else if (h.itemId && c.item(h.itemId)) {
      items.add(h.itemId);
      wholeItems.add(h.itemId);
    }
  }

  const projects = new Set<string>();
  const archivedProjects = new Set<string>();
  let inbox = false;
  let archivedInbox = false;
  for (const id of items) {
    const item = c.item(id);
    if (item) (item.archived ? archivedProjects : projects).add(item.projectSlug);
  }
  for (const s of found.values()) {
    if (!s.itemId) {
      if (s.archived) archivedInbox = true;
      else inbox = true;
      continue;
    }
    const item = c.item(s.itemId);
    // Shown under its item when both are live or both archived; an archived
    // session of a live item is listed in its project's Archive group.
    if (item && item.archived === s.archived) items.add(item.id);
    const slug = item?.projectSlug ?? s.itemId.slice(0, s.itemId.indexOf('/'));
    (s.archived || item?.archived ? archivedProjects : projects).add(slug);
  }
  return { items, wholeItems, sessions: new Set(found.keys()), projects, archivedProjects, inbox, archivedInbox };
}

function itemTarget(item: ItemEntry, projectName: string | undefined): FilterTarget {
  return {
    kind: 'item',
    projectSlug: item.projectSlug,
    projectName,
    labels: item.item?.labels,
    phase: item.phase,
    key: item.key,
    archived: item.archived,
    updated: item.item?.updated ?? item.item?.created ?? '',
  };
}

function sessionTarget(s: SessionEntry, item: ItemEntry | undefined, projectName: string | undefined): FilterTarget {
  return {
    kind: 'session',
    projectSlug: item?.projectSlug ?? (s.itemId ? s.itemId.slice(0, s.itemId.indexOf('/')) : undefined),
    projectName,
    labels: item?.item?.labels,
    phase: item?.phase,
    key: item?.key,
    provider: s.provider,
    archived: s.archived,
    updated: s.updated,
  };
}
