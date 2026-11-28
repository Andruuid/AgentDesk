// The search API other features use (S-34): `ctx.search.search(query)` with
// the full filter syntax (queryParser.ts), answered by the window's index
// worker. The search feature provides its SearchIndex; until then (or after
// it was disposed) results are "not ready". For the board search (S-16), the
// tree filter and the QuickPick. No vscode import.

import { parseQuery, type ParsedQuery } from './queryParser';
import type { SearchResult } from './searchIndex';

export interface SearchProvider {
  search(query: string, limit?: number): Promise<SearchResult>;
}

export class SearchService {
  private provider: SearchProvider | undefined;

  /** Called by the search feature once its index exists. */
  provide(provider: SearchProvider): { dispose(): void } {
    this.provider = provider;
    return {
      dispose: () => {
        if (this.provider === provider) this.provider = undefined;
      },
    };
  }

  get available(): boolean {
    return this.provider !== undefined;
  }

  /** Runs `query` (text and filters) against the index; at most `limit` hits per type. */
  search(query: string, limit = 50): Promise<SearchResult> {
    if (!this.provider || !query.trim()) return Promise.resolve({ hits: [], notReady: !this.provider, partial: false });
    return this.provider.search(query, limit);
  }

  /** The parser, re-exported for callers that show or apply filters themselves. */
  parse(query: string): ParsedQuery {
    return parseQuery(query);
  }
}
