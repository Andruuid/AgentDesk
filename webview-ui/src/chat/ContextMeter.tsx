// Context-window meter, right-aligned in the chat header: a small ring and
// "34%" (warning color from 80%, error color from 95%). Hover or keyboard
// focus opens a popover that drops down, right-aligned (the header is at the
// top, so it is never clipped): the total, then one row per category the
// provider reported (swatch, name, tokens, share of the window).

import { type CSSProperties, useId, useState } from 'react';
import type { ContextState } from './chatReducer';

/** 950 → "950", 45_210 → "45.2k", 200_000 → "200k", 1_200_000 → "1.2M". */
export function formatTokens(n: number): string {
  const v = Math.max(0, n);
  if (v < 1000) return String(Math.round(v));
  const [div, unit] = v < 999_500 ? [1000, 'k'] : [1_000_000, 'M'];
  const x = v / div;
  const text = x < 100 ? (Math.round(x * 10) / 10).toFixed(1).replace(/\.0$/, '') : String(Math.round(x));
  return `${text}${unit}`;
}

/** Share of the window in whole percent (0 for a missing limit). */
export function contextPercent(used: number, limit: number): number {
  return limit > 0 ? Math.round((Math.max(0, used) / limit) * 100) : 0;
}

export function meterLevel(percent: number): 'ok' | 'warning' | 'error' {
  return percent >= 95 ? 'error' : percent >= 80 ? 'warning' : 'ok';
}

const SWATCHES = [
  'var(--vscode-charts-blue)',
  'var(--vscode-charts-purple)',
  'var(--vscode-charts-orange)',
  'var(--vscode-charts-green)',
  'var(--vscode-charts-yellow)',
  'var(--vscode-charts-red)',
];

/** Free space has an empty swatch, the buffer a grey one; the rest take chart colors in order. */
function swatchStyle(id: string, index: number): CSSProperties {
  const key = id.toLowerCase().replace(/[_\s]/g, '');
  if (key.includes('free')) return { background: 'transparent' };
  if (key.includes('buffer')) return { background: 'var(--vscode-disabledForeground)' };
  return { background: SWATCHES[index % SWATCHES.length] };
}

const R = 5;
const CIRCUMFERENCE = 2 * Math.PI * R;

export function ContextMeter({ context }: { context: ContextState }) {
  const [open, setOpen] = useState(false);
  const popoverId = useId();
  const { usedTokens: used, limitTokens: limit } = context;
  const percent = contextPercent(used, limit);
  const level = meterLevel(percent);
  const total = `${formatTokens(used)} / ${formatTokens(limit)} tokens (${percent}%)`;
  const filled = Math.min(1, percent / 100) * CIRCUMFERENCE;
  let colored = 0;

  return (
    <div
      className={`context-meter context-meter-${level}`}
      data-testid="context-meter"
      tabIndex={0}
      // An empty title keeps the header's own tooltip (the work item) off the meter.
      title=""
      aria-label={`Context window: ${total}`}
      aria-describedby={open ? popoverId : undefined}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)}
      onKeyDown={(e) => {
        if (e.key === 'Escape') setOpen(false);
      }}
    >
      <svg className="context-ring" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
        <circle className="context-ring-track" cx="7" cy="7" r={R} />
        <circle
          className="context-ring-fill"
          cx="7"
          cy="7"
          r={R}
          strokeDasharray={`${filled} ${CIRCUMFERENCE}`}
          transform="rotate(-90 7 7)"
        />
      </svg>
      <span className="context-percent">{percent}%</span>
      {open && (
        <div className="context-popover" id={popoverId} role="tooltip" data-testid="context-popover">
          <div className="context-popover-title">Context window</div>
          <div className="context-popover-total">{total}</div>
          {context.categories?.length ? (
            <table className="context-table">
              <tbody>
                {context.categories.map((c) => {
                  const free = /free|buffer/i.test(c.id);
                  const style = swatchStyle(c.id, free ? 0 : colored++);
                  return (
                    <tr key={c.id}>
                      <td>
                        <span className="context-swatch" style={style} />
                      </td>
                      <td className="context-name">{c.name}</td>
                      <td className="context-num">{formatTokens(c.tokens)}</td>
                      <td className="context-num">{contextPercent(c.tokens, limit)}%</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : null}
        </div>
      )}
    </div>
  );
}
