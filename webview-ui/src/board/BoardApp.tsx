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
import { type CSSProperties, useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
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
import { type CardMenuEntry, CardMenu } from './CardMenu';
import { Column } from './Column';
import { FilterBar } from './FilterBar';
import { ZoomControl } from './ZoomControl';
import { type ViewStateApi, readZoom, stepZoom, writeZoom } from './zoom';

export interface BoardAppProps {
  post(message: BoardWebviewToHost): void;
  /** Webview state (vscode.getState/setState) for the zoom; without it the zoom is not kept. */
  viewState?: ViewStateApi;
}

/** Typing pause before the search box asks the host (results land within 300 ms of typing stopping). */
export const SEARCH_DEBOUNCE_MS = 250;
const MATCH_ALL: TextMatcher = () => true;

// Enter opens the chat (Card), so only Space picks a card up; both drop it.
const KEYBOARD_CODES = {
  start: [KeyboardCode.Space],
  cancel: [KeyboardCode.Esc],
  end: [KeyboardCode.Space, KeyboardCode.Enter],
};

const INSTRUCTIONS =
  'Press Enter to open the chat of a work item. To move it, press Space to pick it up, use the left and right arrow keys to choose a phase, ' +
  'then press Space to drop it, or Escape to cancel.';

export function BoardApp({ post, viewState }: BoardAppProps) {
  const [state, dispatch] = useReducer(boardReducer, initialBoardState);
  const [active, setActive] = useState<BoardCard | undefined>();
  const nextRequest = useRef(1);
  const nextSearch = useRef(1);
  const searched = useRef(false);
  const [zoom, setZoomState] = useState(() => readZoom(viewState));
  const [menu, setMenu] = useState<{ card: BoardCard; x: number; y: number } | undefined>();
  // True from a drag's start until just after it ends: the click that ends a drag opens nothing.
  const dragging = useRef(false);
  const columnsEl = useRef<HTMLDivElement>(null);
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
    useSensor(KeyboardSensor, { coordinateGetter, keyboardCodes: KEYBOARD_CODES }),
  );

  const endDrag = (): void => {
    setActive(undefined);
    setTimeout(() => {
      dragging.current = false;
    }, 0);
  };
  const onDragStart = (e: DragStartEvent): void => {
    dragging.current = true;
    setMenu(undefined);
    setActive(cardOf(columnsRef.current, String(e.active.id)));
  };
  const onDragEnd = ({ active: a, over }: DragEndEvent): void => {
    endDrag();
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

  const onActivate = useCallback(
    (card: BoardCard): void => {
      if (dragging.current) return;
      post(card.archived ? { type: 'open', itemId: card.id } : { type: 'openChat', itemId: card.id });
    },
    [post],
  );
  const onMenu = useCallback((card: BoardCard, x: number, y: number): void => {
    if (!dragging.current) setMenu({ card, x, y });
  }, []);
  const closeMenu = useCallback(() => setMenu(undefined), []);

  const setZoom = useCallback(
    (next: number): void => {
      setZoomState(next);
      writeZoom(viewState, next);
    },
    [viewState],
  );
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const loaded = model !== undefined;
  // Ctrl/Cmd + wheel over the columns zooms. Not passive, so the page itself does not zoom or scroll.
  useEffect(() => {
    const el = columnsEl.current;
    if (!el) return;
    const onWheel = (e: WheelEvent): void => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const next = stepZoom(zoomRef.current, -e.deltaY);
      if (next !== zoomRef.current) setZoom(next);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [setZoom, loaded]);

  const onRestore = useCallback((itemId: string) => post({ type: 'restore', itemId }), [post]);
  const announcements = useMemo(() => makeAnnouncements(columnsRef), []);

  if (!model) return <p className="board-empty">Loading the board…</p>;
  const count = (cols: readonly BoardColumn[]): number => cols.reduce((n, c) => n + c.cards.length, 0);
  return (
    // The zoom scales column width, gaps, padding and font size through --board-zoom (board.css).
    <div className="board" style={{ '--board-zoom': String(zoom / 100) } as CSSProperties}>
      <div className="board-toolbar">
        <FilterBar
          filter={filter}
          options={options}
          shown={count(columns)}
          total={count(unfiltered)}
          doneName={columns.find((c) => c.done)?.name}
          notReady={Boolean(text && search?.notReady)}
          onChange={onFilter}
        />
        <ZoomControl zoom={zoom} onChange={setZoom} />
      </div>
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
        onDragCancel={endDrag}
        accessibility={{ announcements, screenReaderInstructions: { draggable: INSTRUCTIONS } }}
      >
        <div className="board-columns" ref={columnsEl}>
          {columns.map((column, index) => (
            <Column
              key={column.id}
              column={column}
              index={index}
              onActivate={onActivate}
              onMenu={onMenu}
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
      {menu && (
        <CardMenu
          x={menu.x}
          y={menu.y}
          entries={menuEntries(menu.card, columns, post, startMove)}
          onClose={closeMenu}
        />
      )}
    </div>
  );
}

/** The card menu: chat, new session, item details, then a "Move to" entry per other phase. */
function menuEntries(
  card: BoardCard,
  columns: readonly BoardColumn[],
  post: BoardAppProps['post'],
  move: (itemId: string, columnId: string) => void,
): CardMenuEntry[] {
  const itemId = card.id;
  const details: CardMenuEntry = { label: 'Item details…', run: () => post({ type: 'open', itemId }) };
  if (card.archived) return [details, { label: 'Restore', run: () => post({ type: 'restore', itemId }) }];
  const current = columnOf(columns, itemId)?.id;
  const moves = columns
    .filter((c) => !c.unknown && c.id !== current)
    .map((c, i): CardMenuEntry => ({ label: `Move to ${c.name}`, run: () => move(itemId, c.id), separator: i === 0 }));
  return [
    { label: 'Open chat', run: () => post({ type: 'openChat', itemId }) },
    { label: 'New session', run: () => post({ type: 'newSession', itemId }) },
    details,
    ...moves,
  ];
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
