import { useDraggable } from '@dnd-kit/core';
import { memo } from 'react';
import type { BoardCard } from '../../../src/shared/protocol/board';

export interface CardProps {
  card: BoardCard;
  columnId: string;
  onOpen(itemId: string): void;
  /** The "Move to Review?" hint was clicked. */
  onSuggest(itemId: string, columnId: string): void;
  /** Restore on an archived card (S-16). */
  onRestore?(itemId: string): void;
}

/**
 * A draggable card. The floating copy while dragging is CardView inside DragOverlay.
 * Archived cards (S-16) are greyed, not draggable (dnd-kit drops their listeners) and offer Restore.
 */
export const Card = memo(function Card({ card, columnId, onOpen, onSuggest, onRestore }: CardProps) {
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
      onClick={() => onOpen(card.id)}
    >
      <CardView card={card} onSuggest={onSuggest} />
      {archived && onRestore && (
        <button
          type="button"
          className="card-restore secondary"
          onPointerDown={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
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
          onPointerDown={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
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
