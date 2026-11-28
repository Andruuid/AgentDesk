import { act } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChatHeader } from './ChatHeader';
import { chatReducer, initialChatState, type ContextState } from './chatReducer';
import { formatTokens } from './ContextMeter';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(context?: ContextState): void {
  act(() => root.render(<ChatHeader header={{}} status="idle" readOnly={false} context={context} />));
}

const meter = () => container.querySelector<HTMLElement>('[data-testid="context-meter"]');

describe('context meter', () => {
  it('formats token counts', () => {
    expect([950, 45_210, 200_000, 1_200_000, 99_960].map(formatTokens)).toEqual([
      '950',
      '45.2k',
      '200k',
      '1.2M',
      '100k',
    ]);
  });

  it('is hidden until the host sent figures; warns from 80% and errs from 95%', () => {
    render(undefined);
    expect(meter()).toBeNull();
    const state = chatReducer(initialChatState, { type: 'context', usedTokens: 68_000, limitTokens: 200_000 });
    render(state.context);
    expect(meter()!.textContent).toBe('34%');
    expect(meter()!.className).toContain('context-meter-ok');
    render({ usedTokens: 160_000, limitTokens: 200_000 });
    expect(meter()!.className).toContain('context-meter-warning');
    render({ usedTokens: 192_000, limitTokens: 200_000 });
    expect(meter()!.className).toContain('context-meter-error');
  });

  it('opens the breakdown on focus and closes it on blur', () => {
    render({
      usedTokens: 45_200,
      limitTokens: 200_000,
      categories: [
        { id: 'messages', name: 'Messages', tokens: 42_100 },
        { id: 'free_space', name: 'Free space', tokens: 154_800 },
      ],
    });
    const m = meter()!;
    expect(m.tabIndex).toBe(0);
    expect(m.getAttribute('aria-label')).toBe('Context window: 45.2k / 200k tokens (23%)');
    act(() => m.focus());
    const popover = container.querySelector('[data-testid="context-popover"]')!;
    expect(popover.textContent).toContain('45.2k / 200k tokens (23%)');
    const rows = [...popover.querySelectorAll('tr')].map((r) => r.textContent);
    expect(rows).toEqual(['Messages42.1k21%', 'Free space155k77%']);
    act(() => m.blur());
    expect(container.querySelector('[data-testid="context-popover"]')).toBeNull();
  });
});
