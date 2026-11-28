import { useDraggable } from '@dnd-kit/core';
import { memo } from 'react';
import type { BoardCard } from '../../../src/shared/protocol/board';

export interface CardProps {
  card: BoardCard;
  columnId: string;
  /** Click or Enter: open the chat (archived cards: the item details). */
  onActivate(card: BoardCard): void;
  /** Right-click or the "⋯" button: open the card menu at a viewport position. */
  onMenu(card: BoardCard, x: number, y: number): void;
  /** The "Move to Validating?" hint was clicked. */
  onSuggest(itemId: string, columnId: string): void;
  /** Restore on an archived card (S-16). */
  onRestore?(itemId: string): void;
}

/** Keeps a control inside the card away from the drag listeners and the card's own handlers. */
const own = {
  onPointerDown: (e: { stopPropagation(): void }) => e.stopPropagation(),
  onKeyDown: (e: { stopPropagation(): void }) => e.stopPropagation(),
};

/**
 * A draggable card. The floating copy while dragging is CardView inside DragOverlay.
 * Archived cards (S-16) are greyed, not draggable (dnd-kit drops their listeners) and offer Restore.
 * Click and Enter activate it (BoardApp ignores the click that ends a drag); Space picks it up.
 */
export const Card = memo(function Card({ card, columnId, onActivate, onMenu, onSuggest, onRestore }: CardProps) {
  const archived = card.archived === true;
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: card.id,
    data: { columnId },
    disabled: archived,
  });
  return (
    <div
      ref={setNodeRef}
      className={`card${isDragging ? ' card-dragging' : ''}${archived ? ' card-archived' : ''}`}
      data-item-id={card.id}
      data-archived={archived || undefined}
      {...attributes}
      {...listeners}
      onKeyDown={(e) => {
        (listeners?.onKeyDown as ((event: typeof e) => void) | undefined)?.(e);
        if (e.key === 'Enter' && !isDragging && e.target === e.currentTarget) {
          e.preventDefault();
          onActivate(card);
        }
      }}
      onClick={() => onActivate(card)}
      onContextMenu={(e) => {
        e.preventDefault();
        onMenu(card, e.clientX, e.clientY);
      }}
    >
      <CardView card={card} onSuggest={onSuggest} />
      <button
        type="button"
        className="card-more"
        aria-label="More actions"
        title="More actions"
        aria-haspopup="menu"
        {...own}
        onClick={(e) => {
          e.stopPropagation();
          const r = e.currentTarget.getBoundingClientRect();
          onMenu(card, r.left, r.bottom);
        }}
      >
        ⋯
      </button>
      {archived && onRestore && (
        <button
          type="button"
          className="card-restore secondary"
          {...own}
          onClick={(e) => {
            e.stopPropagation();
            onRestore(card.id);
          }}
        >
          Restore
        </button>
      )}
    </div>
  );
});

const LIVE_TEXT = { running: 'Running', 'needs-input': 'Needs input' } as const;

/** Card content. Without `onSuggest` (the drag overlay) the hint is not shown. */
export function CardView({ card, onSuggest }: { card: BoardCard; onSuggest?: CardProps['onSuggest'] }) {
  const sessions = card.sessionCount === 1 ? '1 session' : `${card.sessionCount} sessions`;
  return (
    // Colors come from the model (theme-kind hex); set through CSSOM, which the CSP allows.
    <div className="card-body" style={card.color ? { borderLeftColor: card.color } : undefined}>
      <div className="card-head">
        {card.key && <span className="card-key">{card.key}</span>}
        <span className="card-project">{card.projectName}</span>
        {card.archived && <span className="card-archived-tag">Archived</span>}
        {card.live && (
          <span
            className={`card-live card-live-${card.live}`}
            role="img"
            aria-label={LIVE_TEXT[card.live]}
            title={LIVE_TEXT[card.live]}
          />
        )}
      </div>
      <div className="card-title">{card.title}</div>
      {card.labels.length > 0 && (
        <div className="card-labels">
          {card.labels.map((l) => (
            <span
              key={l.name}
              className="card-label"
              style={l.color ? { borderColor: l.color, color: l.color } : undefined}
            >
              {l.name}
            </span>
          ))}
        </div>
      )}
      {(card.branch || card.sessionCount > 0) && (
        <div className="card-meta">
          {card.branch && (
            <span className="card-branch" title={`Branch ${card.branch}`}>
              {card.branch}
            </span>
          )}
          {card.sessionCount > 0 && <span className="card-sessions">{sessions}</span>}
        </div>
      )}
      {card.suggest && onSuggest && (
        <button
          type="button"
          className="card-hint"
          // Keep the click away from the card's drag listeners and its open handler.
          {...own}
          onClick={(e) => {
            e.stopPropagation();
            onSuggest(card.id, card.suggest!.columnId);
          }}
        >
          Move to {card.suggest.phaseName}?
        </button>
      )}
    </div>
  );
}
