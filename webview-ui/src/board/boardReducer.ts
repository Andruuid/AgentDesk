// Board webview state (S-10): the host's last model plus optimistic moves.
// A drop adds a pending move (card shown in the target column at once); the
// host's `moveResult` removes it. On failure the card snaps back to where the
// model has it and the error is shown. A pending move the model already
// reflects is a no-op, so a fresh model never makes the card jump.
//
// S-11: the filter lives here too. The host sends the persisted one after
// `ready`; `setFilter` is a local change (BoardApp also posts it to the host).
//
// S-16: the latest `searchResult` (older request ids are ignored; the host
// re-sends the latest one when the catalog changes).

import { type BoardFilter, EMPTY_FILTER } from '../../../src/shared/boardFilter';
import type { BoardColumn, BoardHostToWebview, BoardModel } from '../../../src/shared/protocol/board';

export interface PendingMove {
  readonly requestId: number;
  readonly itemId: string;
  readonly columnId: string;
}

export interface SearchState {
  readonly requestId: number;
  readonly query: string;
  readonly itemIds: ReadonlySet<string>;
  readonly notReady: boolean;
}

export interface BoardState {
  readonly model: BoardModel | undefined;
  readonly search?: SearchState;
  readonly pending: readonly PendingMove[];
  readonly error: string | undefined;
  readonly filter: BoardFilter;
}

export type BoardAction =
  | BoardHostToWebview
  | { type: 'moveStarted'; move: PendingMove }
  | { type: 'dismissError' }
  | { type: 'setFilter'; filter: BoardFilter };

export const initialBoardState: BoardState = { model: undefined, pending: [], error: undefined, filter: EMPTY_FILTER };

export function boardReducer(state: BoardState, action: BoardAction): BoardState {
  switch (action.type) {
    case 'model':
      return { ...state, model: action.model };
    case 'moveStarted':
      return {
        ...state,
        error: undefined,
        pending: [...state.pending.filter((p) => p.itemId !== action.move.itemId), action.move],
      };
    case 'moveResult':
      return {
        ...state,
        pending: state.pending.filter((p) => p.requestId !== action.requestId),
        error: action.ok ? state.error : (action.error ?? 'The card could not be moved.'),
      };
    case 'dismissError':
      return { ...state, error: undefined };
    case 'searchResult':
      if (state.search && action.requestId < state.search.requestId) return state;
      return {
        ...state,
        search: {
          requestId: action.requestId,
          query: action.query,
          itemIds: new Set(action.itemIds),
          notReady: action.notReady,
        },
      };
    case 'filter':
    case 'setFilter':
      return { ...state, filter: action.filter };
  }
}

/** Columns as shown: the model with pending moves applied. */
export function visibleColumns(state: BoardState): readonly BoardColumn[] {
  const columns = state.model?.columns ?? [];
  if (!state.pending.length) return columns;
  const result = columns.map((c) => ({ ...c, cards: [...c.cards] }));
  for (const move of state.pending) {
    const target = result.find((c) => c.id === move.columnId);
    if (!target || target.cards.some((c) => c.id === move.itemId)) continue;
    for (const column of result) {
      const i = column.cards.findIndex((c) => c.id === move.itemId);
      if (i < 0) continue;
      target.cards.push(column.cards[i]!);
      column.cards.splice(i, 1);
      break;
    }
  }
  return result;
}
