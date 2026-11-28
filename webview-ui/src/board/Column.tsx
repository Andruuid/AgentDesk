import { useDroppable } from '@dnd-kit/core';
import { memo } from 'react';
import type { FilteredColumn } from '../../../src/shared/boardFilter';
import type { BoardCard } from '../../../src/shared/protocol/board';
import { Card } from './Card';

export interface ColumnProps {
  column: FilteredColumn;
  index: number;
  onActivate(card: BoardCard): void;
  onMenu(card: BoardCard, x: number, y: number): void;
  onSuggest(itemId: string, columnId: string): void;
  onRestore(itemId: string): void;
}

/** One phase column; a drop target unless it collects unknown phases. */
export const Column = memo(function Column({ column, index, onActivate, onMenu, onSuggest, onRestore }: ColumnProps) {
  const { setNodeRef, isOver } = useDroppable({ id: column.id, disabled: column.unknown });
  return (
    <section
      ref={setNodeRef}
      className={`column${isOver ? ' column-over' : ''}${column.unknown ? ' column-unknown' : ''}`}
      data-column-id={column.id}
      data-column-index={index}
      aria-label={`${column.name}, ${column.cards.length} ${column.cards.length === 1 ? 'card' : 'cards'}`}
    >
      <header className="column-header" style={column.color ? { borderTopColor: column.color } : undefined}>
        <span className="column-name">{column.name}</span>
        <span className="column-count">{column.cards.length}</span>
      </header>
      {column.unknown && <p className="column-note">Unknown phase. Drag cards to a phase to fix them.</p>}
      {column.hiddenDone > 0 && (
        <p className="column-note">
          {column.hiddenDone} {column.hiddenDone === 1 ? 'card' : 'cards'} hidden. Turn on "Show {column.name}" to see
          them.
        </p>
      )}
      <div className="column-cards">
        {column.cards.map((card) => (
          <Card
            key={card.id}
            card={card}
            columnId={column.id}
            onActivate={onActivate}
            onMenu={onMenu}
            onSuggest={onSuggest}
            onRestore={onRestore}
          />
        ))}
      </div>
    </section>
  );
});
