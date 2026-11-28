// The board: one column per phase, one card per agent session. Drag a card to
// change its phase; click it to open the session in the Agents window;
// right-click (or ⋯) for the other actions. In the narrow sidebar view the
// columns stack as sections.

import {
  DndContext,
  type DragEndEvent,
  DragOverlay,
  type DragStartEvent,
  PointerSensor,
  pointerWithin,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import { type CSSProperties, type MouseEvent, useEffect, useMemo, useRef, useState } from 'react';
import {
  type BoardCard,
  type BoardModel,
  type CardAction,
  type HostToWebview,
  isPhase,
  type Phase,
  PHASES,
} from '../../src/shared/protocol';
import { readViewState, vscode, type ViewState, writeViewState } from './vscode';

function ago(iso: string): string {
  const min = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (min < 1) return 'now';
  if (min < 60) return `${min}m`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

interface Menu {
  key: string;
  x: number;
  y: number;
}

export function BoardApp() {
  const [model, setModel] = useState<BoardModel>();
  const [surface, setSurface] = useState<'panel' | 'view'>('panel');
  const [view, setView] = useState<ViewState>(readViewState);
  const [menu, setMenu] = useState<Menu>();
  const [dragging, setDragging] = useState<string>();
  const justDragged = useRef(false);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  useEffect(() => {
    const onMsg = (e: MessageEvent<HostToWebview>) => {
      if (e.data?.type === 'model') {
        setModel(e.data.model);
        setSurface(e.data.surface);
      }
    };
    window.addEventListener('message', onMsg);
    vscode.postMessage({ type: 'ready' });
    return () => window.removeEventListener('message', onMsg);
  }, []);

  useEffect(() => writeViewState(view), [view]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(undefined);
    window.addEventListener('click', close);
    window.addEventListener('blur', close);
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('blur', close);
      window.removeEventListener('keydown', close);
    };
  }, [menu]);

  const cards = useMemo(
    () => (model?.cards ?? []).filter((c) => !view.project || c.project === view.project),
    [model, view.project],
  );
  const phases = view.hideComplete ? PHASES.filter((p) => p !== 'Complete') : PHASES;

  const move = (key: string, phase: Phase) => {
    setModel((m) => m && { ...m, cards: m.cards.map((c) => (c.key === key ? { ...c, phase } : c)) });
    vscode.postMessage({ type: 'move', key, phase });
  };

  const onDragStart = (e: DragStartEvent) => setDragging(String(e.active.id));

  const onDragEnd = (e: DragEndEvent) => {
    setDragging(undefined);
    justDragged.current = true;
    setTimeout(() => (justDragged.current = false), 50);
    const phase = e.over?.id;
    if (isPhase(phase)) move(String(e.active.id), phase);
  };

  const act = (key: string, action: CardAction) => vscode.postMessage({ type: 'action', key, action });

  const zoomStyle = { '--board-zoom': view.zoom / 100 } as CSSProperties;

  return (
    <div className={`board surface-${surface}`} style={zoomStyle}>
      <div className="toolbar">
        <select
          aria-label="Project"
          value={view.project}
          onChange={(e) => setView({ ...view, project: e.target.value })}
        >
          <option value="">All projects</option>
          {model?.projects.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
        <label className="toggle" title="Hide the Complete column">
          <input
            type="checkbox"
            checked={view.hideComplete}
            onChange={(e) => setView({ ...view, hideComplete: e.target.checked })}
          />
          Hide complete
        </label>
        <button
          type="button"
          className="text"
          title="Choose the projects on the board"
          onClick={() => vscode.postMessage({ type: 'chooseProjects' })}
        >
          Projects…
        </button>
        <span className="spacer" />
        {surface === 'panel' && (
          <label className="zoom" title="Zoom (Ctrl + wheel)">
            <input
              type="range"
              min={50}
              max={100}
              step={10}
              value={view.zoom}
              aria-label="Zoom"
              onChange={(e) => setView({ ...view, zoom: Number(e.target.value) })}
            />
            <span>{view.zoom}%</span>
          </label>
        )}
        <button type="button" className="icon" title="Refresh" onClick={() => vscode.postMessage({ type: 'refresh' })}>
          ↻
        </button>
      </div>
      {!model ? (
        <div className="empty">Reading sessions…</div>
      ) : !model.projects.length ? (
        <div className="empty">
          No projects on the board yet.{' '}
          <button type="button" className="link" onClick={() => vscode.postMessage({ type: 'chooseProjects' })}>
            Choose projects…
          </button>
        </div>
      ) : (
        <DndContext
          sensors={sensors}
          collisionDetection={pointerWithin}
          onDragStart={onDragStart}
          onDragEnd={onDragEnd}
          onDragCancel={() => setDragging(undefined)}
        >
          <div
            className="columns"
            onWheel={(e) => {
              if (!e.ctrlKey || surface !== 'panel') return;
              const zoom = Math.min(100, Math.max(50, view.zoom + (e.deltaY < 0 ? 10 : -10)));
              setView({ ...view, zoom });
            }}
          >
            {phases.map((phase) => (
              <Column key={phase} phase={phase} cards={cards.filter((c) => c.phase === phase)}>
                {(card) => (
                  <Card
                    key={card.key}
                    card={card}
                    onOpen={() => !justDragged.current && act(card.key, 'open')}
                    onMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setMenu({ key: card.key, x: e.clientX, y: e.clientY });
                    }}
                  />
                )}
              </Column>
            ))}
          </div>
          <DragOverlay dropAnimation={null}>
            {dragging && model.cards.find((c) => c.key === dragging) && (
              <CardView card={model.cards.find((c) => c.key === dragging)!} className="card overlay" />
            )}
          </DragOverlay>
        </DndContext>
      )}
      {menu && (
        <CardMenu
          menu={menu}
          phase={model?.cards.find((c) => c.key === menu.key)?.phase}
          onAction={(a) => act(menu.key, a)}
          onMove={(p) => move(menu.key, p)}
        />
      )}
    </div>
  );
}

function Column(p: { phase: Phase; cards: BoardCard[]; children(card: BoardCard): React.ReactNode }) {
  const { setNodeRef, isOver } = useDroppable({ id: p.phase });
  return (
    <section ref={setNodeRef} className={`column phase-${p.phase.toLowerCase()}${isOver ? ' over' : ''}`}>
      <header>
        <span className="phase-dot" />
        {p.phase}
        <span className="count">{p.cards.length}</span>
      </header>
      <div className="cards">{p.cards.map((c) => p.children(c))}</div>
    </section>
  );
}

function Card(p: { card: BoardCard; onOpen(): void; onMenu(e: MouseEvent): void }) {
  const { card } = p;
  // The card stays in place (dimmed) while a floating copy (DragOverlay) follows
  // the pointer: a moved card would be clipped by its column's scroll area.
  const { setNodeRef, listeners, attributes, isDragging } = useDraggable({ id: card.key });
  return (
    <CardView
      card={card}
      nodeRef={setNodeRef}
      className={`card${isDragging ? ' dragging' : ''}`}
      title={`${card.cwd}${card.branch ? ` · ${card.branch}` : ''}\nClick: open in the Agents window · Drag: change phase · Right-click: more`}
      onClick={p.onOpen}
      onContextMenu={p.onMenu}
      onMore={p.onMenu}
      {...listeners}
      {...attributes}
    />
  );
}

type CardViewProps = {
  card: BoardCard;
  className: string;
  nodeRef?: (el: HTMLElement | null) => void;
  onMore?(e: MouseEvent): void;
} & Omit<React.HTMLAttributes<HTMLElement>, 'className'>;

function CardView({ card, nodeRef, onMore, ...rest }: CardViewProps) {
  return (
    <article ref={nodeRef} {...rest}>
      <div className="card-title">{card.title}</div>
      <div className="card-meta">
        <span className={`provider provider-${card.provider}`}>{card.provider === 'claude' ? 'Claude' : 'Copilot'}</span>
        <span className="project">{card.project}</span>
        {card.branch && <span className="branch">⎇ {card.branch}</span>}
        <span className="spacer" />
        <span className="ago">{ago(card.updated)}</span>
        {onMore && (
          <button
            type="button"
            className="icon more"
            aria-label="More"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={onMore}
          >
            ⋯
          </button>
        )}
      </div>
    </article>
  );
}

function CardMenu(p: { menu: Menu; phase?: Phase; onAction(a: CardAction): void; onMove(p: Phase): void }) {
  const style = { left: Math.min(p.menu.x, window.innerWidth - 220), top: Math.min(p.menu.y, window.innerHeight - 260) };
  return (
    <div className="menu" style={style} role="menu">
      {(
        [
          ['open', 'Open in Agents window'],
          ['terminal', 'Resume in terminal'],
          ['project', 'Set project…'],
          ['file', 'Show session file'],
        ] as const
      ).map(([a, label]) => (
        <button key={a} type="button" role="menuitem" onClick={() => p.onAction(a)}>
          {label}
        </button>
      ))}
      <hr />
      {PHASES.filter((ph) => ph !== p.phase).map((ph) => (
        <button key={ph} type="button" role="menuitem" onClick={() => p.onMove(ph)}>
          Move to {ph}
        </button>
      ))}
    </div>
  );
}
