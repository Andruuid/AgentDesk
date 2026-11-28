// Board search box (S-16). Pure, no vscode import.
//
// The query takes the full search syntax (core/index/queryParser.ts). Filters
// and names match the catalog in memory (matchCatalog, the same rules as the
// tree filter and the QuickPick), so `label:backend` or `SHOP-482` work even
// while the index is not ready. Free text also asks the index (SearchService)
// for full-text hits: an item hit, a context-file hit or a session hit puts
// its work item in the result ("rounding" finds the item whose session
// mentions it). When the index can't be asked the result says `notReady`.

import { matchCatalog } from '../index/filterMatch';
import { parseQuery } from '../index/queryParser';
import type { SearchHit } from '../index/searchQuery';
import type { SearchService } from '../index/searchService';
import type { CatalogReader } from '../vault/catalog';

export const BOARD_INDEX_HITS_PER_TYPE = 200;

export interface BoardSearchResult {
  /** Ids of the matching work items (archived included). */
  readonly itemIds: string[];
  /** The query had free text and the index could not be asked: only metadata matched. */
  readonly notReady: boolean;
}

export type BoardSearchCatalog = Parameters<typeof matchCatalog>[0];

export async function searchBoard(
  catalog: BoardSearchCatalog & Pick<CatalogReader, 'ready'>,
  index: Pick<SearchService, 'available' | 'search'> | undefined,
  query: string,
): Promise<BoardSearchResult> {
  await catalog.ready();
  const parsed = parseQuery(query);
  let hits: readonly SearchHit[] = [];
  let notReady = false;
  if (parsed.text.trim()) {
    if (index?.available) {
      const result = await index.search(query, BOARD_INDEX_HITS_PER_TYPE);
      hits = result.hits;
      notReady = result.notReady;
    } else notReady = true;
  }
  return { itemIds: [...matchCatalog(catalog, parsed, hits).items], notReady };
}
