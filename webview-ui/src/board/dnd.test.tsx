import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardHostToWebview, BoardModel, BoardWebviewToHost } from '../../../src/shared/protocol/board';
import { BoardApp } from './BoardApp';
import { boardReducer, initialBoardState, visibleColumns } from './boardReducer';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const card = (id: string, key: string, title: string) => ({
  id,
  projectSlug: 'shop',
  projectName: 'Shop',
  color: '#F0883E',
  key,
  title,
  labels: [{ name: 'backend', color: '#58A6FF' }],
  sessionCount: 0,
});

const model: BoardModel = {
  columns: [
    { id: 'new', name: 'New', unknown: false, done: false, cards: [card('shop/482', 'SHOP-482', 'Discount codes')] },
    {
      id: 'implementation',
      name: 'Implementation',
      unknown: false,
      done: false,
      cards: [card('shop/1', 'SHOP-1', 'Cart')],
    },
    { id: 'review', name: 'Review', unknown: false, done: false, cards: [] },
    { id: 'unknown:qa', name: 'QA', unknown: true, done: false, cards: [card('shop/9', 'SHOP-9', 'Odd')] },
  ],
};

let container: HTMLDivElement;
let root: Root;
let posted: BoardWebviewToHost[];

// happy-dom has no layout: give columns and cards rects from their position on the board.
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

const tick = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));
const send = (msg: BoardHostToWebview) =>
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { data: msg }));
  });
const key = async (target: Element, code: string) => {
  await act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { code, key: code === 'Space' ? ' ' : code, bubbles: true }));
  });
  await tick();
};
const cardsIn = (columnId: string) =>
  [...container.querySelectorAll(`[data-column-id="${columnId}"] [data-item-id]`)].map((e) =>
    e.getAttribute('data-item-id'),
  );
const cardEl = (id: string) => container.querySelector<HTMLElement>(`[data-item-id="${id}"]`)!;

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
  vi.restoreAllMocks();
});

async function keyboardMove(id: string, arrows: string[]): Promise<void> {
  const el = cardEl(id);
  el.focus();
  await key(el, 'Space');
  for (const a of arrows) await key(el, a);
  await key(el, 'Space');
}

describe('board drag & drop', () => {
  it('sends ready and renders columns, cards and label colors', () => {
    expect(posted[0]).toEqual({ type: 'ready' });
    expect(cardsIn('new')).toEqual(['shop/482']);
    expect(cardsIn('implementation')).toEqual(['shop/1']);
    expect(cardEl('shop/482').textContent).toContain('SHOP-482');
    expect(cardEl('shop/482').querySelector<HTMLElement>('.card-label')?.style.borderColor).toBeTruthy();
  });

  it('moves a card with Space, arrows, Space and dispatches a move message', async () => {
    await keyboardMove('shop/482', ['ArrowRight', 'ArrowRight']);
    expect(posted.filter((m) => m.type === 'move')).toEqual([
      { type: 'move', requestId: 1, itemId: 'shop/482', columnId: 'review' },
    ]);
    // Optimistic: shown in Review at once.
    expect(cardsIn('review')).toEqual(['shop/482']);
    expect(cardsIn('new')).toEqual([]);
    // The host confirms and pushes the fresh model.
    await send({ type: 'model', model: moved(model, 'shop/482', 'new', 'review') });
    await send({ type: 'moveResult', requestId: 1, ok: true });
    expect(cardsIn('review')).toEqual(['shop/482']);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('never drops on an unknown-phase column', async () => {
    await keyboardMove('shop/1', ['ArrowRight', 'ArrowRight', 'ArrowRight']);
    expect(posted.filter((m) => m.type === 'move')).toEqual([
      { type: 'move', requestId: 1, itemId: 'shop/1', columnId: 'review' },
    ]);
  });

  it('snaps the card back and shows the error when the move fails', async () => {
    await keyboardMove('shop/482', ['ArrowRight']);
    expect(cardsIn('implementation')).toEqual(['shop/1', 'shop/482']);
    await send({
      type: 'moveResult',
      requestId: 1,
      ok: false,
      error: 'The vault is write-locked, nothing was written.',
    });
    expect(cardsIn('new')).toEqual(['shop/482']);
    expect(cardsIn('implementation')).toEqual(['shop/1']);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('write-locked');
  });

  it('Escape cancels without a move; a click posts openChat', async () => {
    const el = cardEl('shop/482');
    el.focus();
    await key(el, 'Space');
    await key(el, 'ArrowRight');
    await key(el, 'Escape');
    expect(posted.some((m) => m.type === 'move')).toBe(false);
    expect(cardsIn('new')).toEqual(['shop/482']);
    await act(() => cardEl('shop/482').click());
    expect(posted.at(-1)).toEqual({ type: 'openChat', itemId: 'shop/482' });
  });

  it('Enter opens the chat instead of picking the card up; a keyboard drop posts no openChat', async () => {
    const el = cardEl('shop/482');
    el.focus();
    await key(el, 'Enter');
    expect(posted.at(-1)).toEqual({ type: 'openChat', itemId: 'shop/482' });
    posted = [];
    await keyboardMove('shop/482', ['ArrowRight']);
    expect(posted.map((m) => m.type)).toEqual(['move']);
  });

  it('the click that ends a pointer drag does not open the chat', async () => {
    const el = cardEl('shop/482');
    const pointer = (type: string, target: EventTarget, x: number) =>
      act(() => {
        target.dispatchEvent(
          new PointerEvent(type, { bubbles: true, isPrimary: true, button: 0, clientX: x, clientY: 60 }),
        );
      });
    await pointer('pointerdown', el, 20);
    await pointer('pointermove', document, 120);
    await pointer('pointermove', document, 320);
    await pointer('pointerup', document, 320);
    await act(() => el.click());
    expect(posted.map((m) => m.type)).toContain('move');
    expect(posted.some((m) => m.type === 'openChat')).toBe(false);
  });

  it('ignores malformed host messages', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await send({ type: 'model', model: { columns: 'nope' } } as never);
    expect(cardsIn('new')).toEqual(['shop/482']);
  });
});

describe('boardReducer', () => {
  it('a pending move the model already reflects keeps the model order', () => {
    let s = boardReducer(initialBoardState, { type: 'model', model });
    s = boardReducer(s, {
      type: 'moveStarted',
      move: { requestId: 1, itemId: 'shop/482', columnId: 'implementation' },
    });
    s = boardReducer(s, { type: 'model', model: moved(model, 'shop/482', 'new', 'implementation', true) });
    expect(visibleColumns(s)[1]!.cards.map((c) => c.id)).toEqual(['shop/482', 'shop/1']);
  });
});

describe('board.css', () => {
  it('takes every color from --vscode-* variables', () => {
    const css = readFileSync(join(process.cwd(), 'webview-ui/src/board/board.css'), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|\b(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/i);
    const colorProps =
      css.match(/(^|[\s;{])(color|background(-color)?|border(-(?!collapse)\w+)?|outline(-color)?)\s*:[^;]+/g) ?? [];
    for (const decl of colorProps) {
      const value = decl.split(':').slice(1).join(':');
      const stripped = value.replace(/var\(--vscode-[\w-]+(,\s*(var\(--vscode-[\w-]+\)|transparent))?\)/g, '');
      expect(stripped, decl.trim()).not.toMatch(/\b(?!(solid|dashed|none|transparent|inherit|px|\d))[a-z]{3,}\b/i);
    }
  });
});

function moved(m: BoardModel, id: string, from: string, to: string, first = false): BoardModel {
  const c = m.columns.find((x) => x.id === from)!.cards.find((x) => x.id === id)!;
  return {
    columns: m.columns.map((col) => ({
      ...col,
      cards:
        col.id === from
          ? col.cards.filter((x) => x.id !== id)
          : col.id === to
            ? first
              ? [c, ...col.cards]
              : [...col.cards, c]
            : col.cards,
    })),
  };
}
