import { type KeyboardEvent as ReactKeyboardEvent, useEffect, useRef } from 'react';

export interface CardMenuEntry {
  readonly label: string;
  run(): void;
  /** Draws a separator above the entry. */
  readonly separator?: boolean;
}

export interface CardMenuProps {
  /** Viewport position of the menu's top-left corner. */
  x: number;
  y: number;
  entries: readonly CardMenuEntry[];
  onClose(): void;
}

/**
 * The card's context menu: a small popover (right-click or the "⋯" button).
 * Closes on Escape, an outside pointer down, window blur or resize, or picking an entry.
 * Up/Down move between entries.
 */
export function CardMenu({ x, y, entries, onClose }: CardMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>('button')?.focus();
    const onPointerDown = (e: PointerEvent): void => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    const onBlurWindow = (): void => onClose();
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', onBlurWindow);
    window.addEventListener('resize', onBlurWindow);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', onBlurWindow);
      window.removeEventListener('resize', onBlurWindow);
    };
  }, [onClose]);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const buttons = [...(ref.current?.querySelectorAll<HTMLButtonElement>('button') ?? [])];
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = buttons[(i + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length];
    next?.focus();
  };

  // Keep it on screen (no layout in tests: the sizes are then 0).
  const left = Math.max(0, Math.min(x, window.innerWidth - 200));
  const top = Math.max(0, Math.min(y, window.innerHeight - (entries.length * 24 + 12)));
  return (
    <div ref={ref} className="card-menu" role="menu" style={{ left, top }} onKeyDown={onKeyDown}>
      {entries.map((entry) => (
        <div key={entry.label} role="none">
          {entry.separator && <div className="card-menu-separator" role="separator" />}
          <button
            type="button"
            role="menuitem"
            className="card-menu-item"
            onClick={() => {
              onClose();
              entry.run();
            }}
          >
            {entry.label}
          </button>
        </div>
      ))}
    </div>
  );
}
