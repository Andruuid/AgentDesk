// S-34 AC5: a search hit in turn n opens the session scrolled to that turn, highlighted.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostToWebview } from '../../../src/shared/protocol/chat';
import { ChatApp } from './ChatApp';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let scrolled: Element[];

const host = (msg: HostToWebview) =>
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { data: msg }));
  });

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  scrolled = [];
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this);
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => root.render(<ChatApp post={() => undefined} />));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

const history = Array.from({ length: 20 }, (_, i) => ({
  role: i % 2 ? ('assistant' as const) : ('user' as const),
  text: `turn ${i}`,
  turn: i < 10 ? i : i + 1, // turn 10 is a file edit without a line
}));

describe('revealTurn (S-34)', () => {
  it('scrolls the saved turn into view and highlights it briefly', async () => {
    await host({ type: 'init', sessionId: 's1', providerLabel: 'Echo', history });
    await host({ type: 'revealTurn', turn: 14 });
    const el = scrolled.at(-1)!;
    expect(el.textContent).toContain('turn 13'); // history index 13 carries turn 14
    expect(el.classList.contains('turn-highlight')).toBe(true);
    await act(() => vi.advanceTimersByTime(2_500));
    expect(el.classList.contains('turn-highlight')).toBe(false);
  });

  it('a turn without a line reveals the next shown one; a reveal before the history waits for it', async () => {
    await host({ type: 'revealTurn', turn: 10 });
    expect(scrolled.filter((e) => e.classList.contains('turn-highlight'))).toHaveLength(0);
    await host({ type: 'init', sessionId: 's1', providerLabel: 'Echo', history });
    const el = scrolled.at(-1)!;
    expect(el.textContent).toContain('turn 10'); // history index 10 = turn 11
    expect(el.classList.contains('turn-highlight')).toBe(true);
  });
});
