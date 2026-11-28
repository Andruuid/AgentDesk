import { memo } from 'react';
import { ZOOM_MAX, ZOOM_MIN, ZOOM_STEP, clampZoom } from './zoom';

export interface ZoomControlProps {
  /** Percent, ZOOM_MIN..ZOOM_MAX. */
  zoom: number;
  onChange(zoom: number): void;
}

/** The board toolbar's zoom slider (also Ctrl/Cmd + wheel over the columns). */
export const ZoomControl = memo(function ZoomControl({ zoom, onChange }: ZoomControlProps) {
  return (
    <label className="board-zoom" title="Zoom (Ctrl/Cmd + mouse wheel over the board)">
      <span className="board-zoom-label">Zoom</span>
      <input
        type="range"
        aria-label="Zoom"
        min={ZOOM_MIN}
        max={ZOOM_MAX}
        step={ZOOM_STEP}
        value={zoom}
        onChange={(e) => onChange(clampZoom(Number(e.target.value)))}
      />
      <span className="board-zoom-value" aria-hidden="true">
        {zoom}%
      </span>
    </label>
  );
});
