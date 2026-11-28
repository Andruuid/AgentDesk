// In-memory name index (S-32, performance rule 5): MiniSearch over work item
// titles, keys and labels and session titles, for typo-tolerant matches the
// FTS index cannot give ("discout" finds "Checkout discount codes"). Lives in
// the index worker next to the FtsStore. No vscode import.
//
// It is a projection of the DB (`FtsStore.nameDocs`), rebuilt from it when
// the store's `version()` changed -- the writer's own writes and, in reader
// windows, the other window's commits alike -- at most every
// `minRebuildMs` (the first build is immediate). ~12k short documents
// rebuild in well under 100 ms in the worker.

import MiniSearch from 'minisearch';
import type { FtsStore, NameDoc } from './ftsStore';

export interface NameHit {
  readonly doc: number;
  readonly kind: NameDoc['kind'];
  /** MiniSearch score; higher is better. */
  readonly score: number;
}

/** Fuzziness: up to 1 edit per 5 characters of a term (min term length for any edit: 3). */
export const NAME_FUZZY = 0.2;

export class NameIndex {
  private search_: MiniSearch<NameDoc> | undefined;
  private kinds = new Map<number, NameDoc['kind']>();
  private builtFor: string | undefined;
  private builtAt = 0;

  constructor(private readonly options: { readonly minRebuildMs?: number; readonly now?: () => number } = {}) {}

  /** Rebuilds from `store` if it changed since the last build (throttled). */
  refresh(store: Pick<FtsStore, 'version' | 'nameDocs'>): void {
    const version = store.version();
    if (version === this.builtFor) return;
    const now = (this.options.now ?? Date.now)();
    if (this.search_ && now - this.builtAt < (this.options.minRebuildMs ?? 1_000)) return;
    this.rebuild(store.nameDocs());
    this.builtFor = version;
    this.builtAt = now;
  }

  rebuild(docs: readonly NameDoc[]): void {
    const ms = new MiniSearch<NameDoc>({
      fields: ['title', 'key', 'labels'],
      storeFields: [],
      searchOptions: { boost: { key: 2, title: 1.5 } },
    });
    ms.addAll(docs);
    this.search_ = ms;
    this.kinds = new Map(docs.map((d) => [d.id, d.kind]));
  }

  /** Drops the index (store reset or closed). */
  clear(): void {
    this.search_ = undefined;
    this.kinds.clear();
    this.builtFor = undefined;
  }

  /** Fuzzy + prefix matches, every query term required, best first. */
  search(query: string, limit = 50): NameHit[] {
    if (!this.search_ || !query.trim()) return [];
    const results = this.search_.search(query, { fuzzy: NAME_FUZZY, prefix: true, combineWith: 'AND' });
    const out: NameHit[] = [];
    for (const r of results) {
      const kind = this.kinds.get(Number(r.id));
      if (kind) out.push({ doc: Number(r.id), kind, score: r.score });
      if (out.length >= limit) break;
    }
    return out;
  }
}
