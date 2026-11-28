import { useDraggable } from '@dnd-kit/core';
import { memo } from 'react';
import type { BoardCard } from '../../../src/shared/protocol/board';

export interface CardProps {
  card: BoardCard;
  columnId: string;
  onOpen(itemId: string): void;
}

/** A draggable card. The floating copy while dragging is CardView inside DragOverlay. */
export const Card = memo(function Card({ card, columnId, onOpen }: CardProps) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id: card.id, data: { columnId } });
  return (
    <div
      ref={setNodeRef}
      className={`card${isDragging ? ' card-dragging' : ''}`}
      data-item-id={card.id}
      {...attributes}
      {...listeners}
      onClick={() => onOpen(card.id)}
    >
      <CardView card={card} />
    </div>
  );
});

export function CardView({ card }: { card: BoardCard }) {
  return (
    // Colors come from the model (theme-kind hex); set through CSSOM, which the CSP allows.
    <div className="card-body" style={card.color ? { borderLeftColor: card.color } : undefined}>
      <div className="card-head">
        {card.key && <span className="card-key">{card.key}</span>}
        <span className="card-project">{card.projectName}</span>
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
    </div>
  );
}
