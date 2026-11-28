// S-16: archived cards (greyed, no drag, Restore) and the search box (debounced, host item set).
import { act } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardCard, BoardHostToWebview, BoardModel, BoardWebviewToHost } from '../../../src/shared/protocol/board';
import { BoardApp, SEARCH_DEBOUNCE_MS } from './BoardApp';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const card = (id: string, over: Partial<BoardCard> = {}): BoardCard => ({
  id,
  projectSlug: 'shop',
  projectName: 'Shop',
  title: id,
  labels: [],
  sessionCount: 0,
  providers: [],
  ...over,
});

const model: BoardModel = {
  columns: [
    { id: 'new', name: 'New', unknown: false, done: false, cards: [card('shop/1', { title: 'Live one' })] },
    {
      id: 'implementation',
      name: 'Implementation',
      unknown: false,
      done: false,
      cards: [card('shop/2', { title: 'Rounding' }), card('shop/9', { title: 'Old cart', archived: true })],
    },
    { id: 'review', name: 'Review', unknown: false, done: false, cards: [] },
    { id: 'done', name: 'Done', unknown: false, done: true, cards: [card('shop/8', { archived: true })] },
  ],
};

let container: HTMLDivElement;
let root: Root;
let posted: BoardWebviewToHost[];

// happy-dom has no layout: columns side by side, cards stacked (as in dnd.test.tsx).
function fakeRect(this: HTMLElement): DOMRect {
  const col = this.closest<HTMLElement>('[data-column-index]');
  let x = 0;
  let y = 0;
  let width = 0;
  let height = 0;
  if (col) {
    x = Number(col.dataset.columnIndex) * 300;
    width = 260;
    height = 600;
    const cardEl = this.closest<HTMLElement>('[data-item-id]');
    if (cardEl) {
      const i = [...(cardEl.parentElement?.children ?? [])].indexOf(cardEl);
      x += 10;
      y = 50 + i * 60;
      width = 240;
      height = 50;
    }
  }
  return { x, y, left: x, top: y, width, height, right: x + width, bottom: y + height, toJSON: () => ({}) } as DOMRect;
}

const send = (msg: BoardHostToWebview) =>
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { data: msg }));
  });
const shown = () => [...container.querySelectorAll('[data-item-id]')].map((e) => e.getAttribute('data-item-id'));
const el = <T extends Element>(selector: string) => container.querySelector<T>(selector)!;
const tick = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));
const key = async (target: Element, code: string) => {
  await act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { code, key: code === 'Space' ? ' ' : code, bubbles: true }));
  });
  await tick();
};
async function keyboardMove(id: string): Promise<void> {
  const card = el<HTMLElement>(`[data-item-id="${id}"]`);
  card.focus();
  await key(card, 'Space');
  await key(card, 'ArrowRight');
  await key(card, 'Space');
}
async function type(text: string): Promise<void> {
  const input = el<HTMLInputElement>('input[aria-label="Search"]');
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(async () => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(fakeRect);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  posted = [];
  await act(() => root.render(<BoardApp post={(m) => posted.push(m)} />));
  await send({ type: 'model', model });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('archived cards (S-16)', () => {
  it('stay hidden until "Show archived" is on, then show greyed, also in a hidden Done column', async () => {
    expect(shown()).toEqual(['shop/1', 'shop/2']);
    await act(() => el<HTMLInputElement>('.filter-archived input').click());
    expect(posted.at(-1)).toEqual({ type: 'filter', filter: { text: '', showDone: false, showArchived: true } });
    expect(shown()).toEqual(['shop/1', 'shop/2', 'shop/9', 'shop/8']);
    const archived = el<HTMLElement>('[data-item-id="shop/9"]');
    expect(archived.classList.contains('card-archived')).toBe(true);
    expect(archived.getAttribute('aria-disabled')).toBe('true');
    expect(archived.textContent).toContain('Archived');
  });

  it('cannot be dragged; Restore posts restore (not open)', async () => {
    await send({ type: 'filter', filter: { text: '', showDone: false, showArchived: true } });
    const announced = () => document.body.textContent ?? '';
    const archived = el<HTMLElement>('[data-item-id="shop/9"]');
    await keyboardMove('shop/9');
    expect(announced()).not.toMatch(/Picked up Old cart|Old cart (dropped|is over|was cancelled)/);
    expect(posted.some((m) => m.type === 'move')).toBe(false);
    // Control: the same keys pick up a live card.
    await keyboardMove('shop/2');
    expect(announced()).toMatch(/Rounding dropped|Picked up Rounding/);
    await act(() => archived.querySelector<HTMLButtonElement>('.card-restore')!.click());
    expect(posted.at(-1)).toEqual({ type: 'restore', itemId: 'shop/9' });
    expect(posted.some((m) => m.type === 'open')).toBe(false);
    // A live card has no Restore button.
    expect(el('[data-item-id="shop/2"] .card-restore')).toBeNull();
  });
});

describe('search box (S-16)', () => {
  it('asks the host after the typing pause and limits cards to the returned item ids', async () => {
    vi.useFakeTimers();
    await type('round');
    await type('rounding');
    expect(posted.some((m) => m.type === 'search')).toBe(false);
    expect(shown()).toEqual(['shop/1', 'shop/2']); // no answer yet: nothing hidden
    await act(() => vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS));
    expect(posted.filter((m) => m.type === 'search')).toEqual([{ type: 'search', requestId: 1, query: 'rounding' }]);
    await send({ type: 'searchResult', requestId: 1, query: 'rounding', itemIds: ['shop/2'], notReady: false });
    expect(shown()).toEqual(['shop/2']);
    expect(container.querySelector('.filter-hint')).toBeNull();
    // A stale answer to an older request is ignored.
    await send({ type: 'searchResult', requestId: 0, query: 'round', itemIds: ['shop/1'], notReady: false });
    expect(shown()).toEqual(['shop/2']);
  });

  it('shows the "index not ready" hint, and clearing the box tells the host', async () => {
    vi.useFakeTimers();
    await type('label:backend cart');
    await act(() => vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS));
    await send({ type: 'searchResult', requestId: 1, query: 'label:backend cart', itemIds: [], notReady: true });
    expect(shown()).toEqual([]);
    expect(el('.filter-hint').textContent).toBe('Index not ready');
    await type('');
    expect(posted.at(-1)).toEqual({ type: 'search', requestId: 2, query: '' });
    expect(shown()).toEqual(['shop/1', 'shop/2']);
    expect(container.querySelector('.filter-hint')).toBeNull();
  });
});
