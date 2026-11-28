import {
  type Announcements,
  type DragEndEvent,
  type DragStartEvent,
  DndContext,
  DragOverlay,
  KeyboardCode,
  type KeyboardCoordinateGetter,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import {
  type BoardFilter,
  type TextMatcher,
  filterColumns,
  filterOptions,
  searchMatcher,
} from '../../../src/shared/boardFilter';
import {
  type BoardCard,
  type BoardColumn,
  type BoardWebviewToHost,
  parseBoardHostMessage,
} from '../../../src/shared/protocol/board';
import { boardReducer, initialBoardState, visibleColumns } from './boardReducer';
import { CardView } from './Card';
import { Column } from './Column';
import { FilterBar } from './FilterBar';

export interface BoardAppProps {
  post(message: BoardWebviewToHost): void;
}

/** Typing pause before the search box asks the host (results land within 300 ms of typing stopping). */
export const SEARCH_DEBOUNCE_MS = 250;
const MATCH_ALL: TextMatcher = () => true;

const INSTRUCTIONS =
  'To move a work item, press Space to pick it up, use the left and right arrow keys to choose a phase, ' +
  'then press Space to drop it, or Escape to cancel.';

export function BoardApp({ post }: BoardAppProps) {
  const [state, dispatch] = useReducer(boardReducer, initialBoardState);
  const [active, setActive] = useState<BoardCard | undefined>();
  const nextRequest = useRef(1);
  const nextSearch = useRef(1);
  const searched = useRef(false);
  const { model, pending, filter, search } = state;
  const unfiltered = useMemo(() => visibleColumns({ ...initialBoardState, model, pending }), [model, pending]);
  // S-16: the free text (full search syntax) is answered by the host with matching item ids; until the
  // first answer arrives every card stays, after that the latest answer applies (no flicker while typing).
  const text = filter.text.trim();
  const matcher = useMemo(() => (search ? searchMatcher(search.itemIds) : MATCH_ALL), [search]);
  const columns = useMemo(() => filterColumns(unfiltered, filter, matcher), [unfiltered, filter, matcher]);
  const options = useMemo(() => filterOptions(unfiltered, filter), [unfiltered, filter]);
  const columnsRef = useRef<readonly BoardColumn[]>(columns);
  columnsRef.current = columns;

  useEffect(() => {
    const onMessage = (event: MessageEvent<unknown>): void => {
      const parsed = parseBoardHostMessage(event.data);
      if (!parsed.ok) {
        console.warn('AgentDesk board: ignored a malformed message', parsed.error);
        return;
      }
      dispatch(parsed.message);
    };
    window.addEventListener('message', onMessage);
    post({ type: 'ready' });
    return () => window.removeEventListener('message', onMessage);
  }, [post]);

  useEffect(() => {
    if (!text) {
      // Tell the host once, so it stops re-running the old query on catalog changes.
      if (searched.current) post({ type: 'search', requestId: nextSearch.current++, query: '' });
      searched.current = false;
      return;
    }
    const timer = setTimeout(() => {
      searched.current = true;
      post({ type: 'search', requestId: nextSearch.current++, query: text });
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text, post]);

  // Left/right jump to the previous/next droppable phase column.
  const coordinateGetter = useCallback<KeyboardCoordinateGetter>((event, { active: id, context }) => {
    const step = event.code === KeyboardCode.Right ? 1 : event.code === KeyboardCode.Left ? -1 : 0;
    if (!step) return undefined;
    event.preventDefault();
    const targets = columnsRef.current.filter((c) => !c.unknown);
    const current = context.over?.id ?? columnOf(columnsRef.current, String(id))?.id;
    let index = targets.findIndex((c) => c.id === current);
    if (index < 0) index = step > 0 ? -1 : targets.length; // from an unknown column
    const next = targets[index + step];
    const rect = next && context.droppableRects.get(next.id);
    return rect ? { x: rect.left + 8, y: rect.top + 40 } : undefined;
  }, []);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter }),
  );

  const onDragStart = (e: DragStartEvent): void => setActive(cardOf(columnsRef.current, String(e.active.id)));
  const onDragEnd = ({ active: a, over }: DragEndEvent): void => {
    setActive(undefined);
    if (!over) return;
    const itemId = String(a.id);
    const target = columnsRef.current.find((c) => c.id === over.id);
    if (!target || target.unknown || columnOf(columnsRef.current, itemId)?.id === target.id) return;
    startMove(itemId, target.id);
  };

  const startMove = useCallback(
    (itemId: string, columnId: string): void => {
      const requestId = nextRequest.current++;
      dispatch({ type: 'moveStarted', move: { requestId, itemId, columnId } });
      post({ type: 'move', requestId, itemId, columnId });
    },
    [post],
  );
  const onFilter = useCallback(
    (next: BoardFilter): void => {
      dispatch({ type: 'setFilter', filter: next });
      post({ type: 'filter', filter: next });
    },
    [post],
  );

  const onOpen = useCallback((itemId: string) => post({ type: 'open', itemId }), [post]);
  const onRestore = useCallback((itemId: string) => post({ type: 'restore', itemId }), [post]);
  const announcements = useMemo(() => makeAnnouncements(columnsRef), []);

  if (!model) return <p className="board-empty">Loading the board…</p>;
  const count = (cols: readonly BoardColumn[]): number => cols.reduce((n, c) => n + c.cards.length, 0);
  return (
    <div className="board">
      <FilterBar
        filter={filter}
        options={options}
        shown={count(columns)}
        total={count(unfiltered)}
        notReady={Boolean(text && search?.notReady)}
        onChange={onFilter}
      />
      {state.error && (
        <div className="board-error" role="alert">
          <span>{state.error}</span>
          <button type="button" className="secondary" onClick={() => dispatch({ type: 'dismissError' })}>
            Dismiss
          </button>
        </div>
      )}
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
        onDragCancel={() => setActive(undefined)}
        accessibility={{ announcements, screenReaderInstructions: { draggable: INSTRUCTIONS } }}
      >
        <div className="board-columns">
          {columns.map((column, index) => (
            <Column
              key={column.id}
              column={column}
              index={index}
              onOpen={onOpen}
              onSuggest={startMove}
              onRestore={onRestore}
            />
          ))}
        </div>
        <DragOverlay dropAnimation={null}>
          {active ? (
            <div className="card card-overlay">
              <CardView card={active} />
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>
    </div>
  );
}

function columnOf(columns: readonly BoardColumn[], itemId: string): BoardColumn | undefined {
  return columns.find((c) => c.cards.some((card) => card.id === itemId));
}

function cardOf(columns: readonly BoardColumn[], itemId: string): BoardCard | undefined {
  return columnOf(columns, itemId)?.cards.find((c) => c.id === itemId);
}

function makeAnnouncements(columns: { readonly current: readonly BoardColumn[] }): Announcements {
  const card = (id: string | number): string => {
    const c = cardOf(columns.current, String(id));
    return c ? (c.key ? `${c.key} ${c.title}` : c.title) : 'Card';
  };
  const column = (id: string | number | undefined): string =>
    columns.current.find((c) => c.id === id)?.name ?? 'no column';
  return {
    onDragStart: ({ active }) => `Picked up ${card(active.id)}.`,
    onDragOver: ({ active, over }) => `${card(active.id)} is over ${column(over?.id)}.`,
    onDragEnd: ({ active, over }) =>
      over ? `${card(active.id)} dropped on ${column(over.id)}.` : `${card(active.id)} dropped.`,
    onDragCancel: ({ active }) => `Moving ${card(active.id)} was cancelled.`,
  };
}
