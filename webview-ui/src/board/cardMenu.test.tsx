import { act } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BoardHostToWebview, BoardModel, BoardWebviewToHost } from '../../../src/shared/protocol/board';
import { BoardApp } from './BoardApp';
import type { ViewStateApi } from './zoom';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const card = (id: string, over: object = {}) => ({
  id,
  projectSlug: 'shop',
  projectName: 'Shop',
  title: id,
  labels: [],
  sessionCount: 0,
  ...over,
});

const model: BoardModel = {
  columns: [
    { id: 'planning', name: 'Planning', unknown: false, done: false, cards: [card('shop/1')] },
    { id: 'implementing', name: 'Implementing', unknown: false, done: false, cards: [] },
    { id: 'complete', name: 'Complete', unknown: false, done: true, cards: [card('shop/old', { archived: true })] },
  ],
};

let container: HTMLDivElement;
let root: Root;
let posted: BoardWebviewToHost[];
let stored: unknown;
const viewState: ViewStateApi = {
  getState: () => stored,
  setState: (s) => {
    stored = s;
  },
};

const send = (msg: BoardHostToWebview) =>
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { data: msg }));
  });
const cardEl = (id: string) => container.querySelector<HTMLElement>(`[data-item-id="${id}"]`)!;
const menuItems = () => [...document.querySelectorAll('.card-menu [role="menuitem"]')].map((b) => b.textContent);
const clickItem = (label: string) =>
  act(() =>
    [...document.querySelectorAll<HTMLButtonElement>('.card-menu [role="menuitem"]')]
      .find((b) => b.textContent === label)!
      .click(),
  );

async function mount(): Promise<void> {
  await act(() => root.render(<BoardApp post={(m) => posted.push(m)} viewState={viewState} />));
  await send({ type: 'filter', filter: { text: '', showDone: true, showArchived: true } });
  await send({ type: 'model', model });
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  posted = [];
  stored = undefined;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('card click and menu', () => {
  it('right-click opens the menu; entries post openChat, newSession, open and move', async () => {
    await mount();
    await act(() => {
      cardEl('shop/1').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 20, clientY: 30 }));
    });
    expect(menuItems()).toEqual(['Open chat', 'New session', 'Item details…', 'Move to Implementing', 'Move to Complete']);
    await clickItem('Item details…');
    expect(posted.at(-1)).toEqual({ type: 'open', itemId: 'shop/1' });
    expect(menuItems()).toEqual([]);

    await act(() => cardEl('shop/1').querySelector<HTMLButtonElement>('.card-more')!.click());
    await clickItem('New session');
    expect(posted.at(-1)).toEqual({ type: 'newSession', itemId: 'shop/1' });
    expect(posted.some((m) => m.type === 'openChat')).toBe(false); // the "⋯" click did not open the chat

    await act(() => cardEl('shop/1').querySelector<HTMLButtonElement>('.card-more')!.click());
    await clickItem('Move to Implementing');
    expect(posted.at(-1)).toMatchObject({ type: 'move', itemId: 'shop/1', columnId: 'implementing' });
  });

  it('closes on Escape and on an outside pointer down', async () => {
    await mount();
    await act(() => cardEl('shop/1').querySelector<HTMLButtonElement>('.card-more')!.click());
    await act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(menuItems()).toEqual([]);
    await act(() => cardEl('shop/1').querySelector<HTMLButtonElement>('.card-more')!.click());
    await act(() => {
      document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    });
    expect(menuItems()).toEqual([]);
  });

  it('an archived card opens its details on click; its menu has details and Restore', async () => {
    await mount();
    await act(() => cardEl('shop/old').click());
    expect(posted.at(-1)).toEqual({ type: 'open', itemId: 'shop/old' });
    await act(() => cardEl('shop/old').querySelector<HTMLButtonElement>('.card-more')!.click());
    expect(menuItems()).toEqual(['Item details…', 'Restore']);
  });
});

describe('zoom', () => {
  const slider = () => container.querySelector<HTMLInputElement>('input[aria-label="Zoom"]')!;
  const zoomVar = () => container.querySelector<HTMLElement>('.board')!.style.getPropertyValue('--board-zoom');

  it('restores the stored zoom, and the slider and Ctrl + wheel change and store it', async () => {
    stored = { zoom: 70, other: 'kept' };
    await mount();
    expect(slider().value).toBe('70');
    expect(zoomVar()).toBe('0.7');
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(slider(), '50');
      slider().dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(stored).toEqual({ zoom: 50, other: 'kept' });
    expect(container.querySelector('.board-zoom-value')?.textContent).toBe('50%');
    const columns = container.querySelector('.board-columns')!;
    // Set ctrlKey on the event itself: happy-dom's WheelEvent may drop modifier keys from its init dict.
    const wheel = (ctrlKey: boolean) => {
      const e = new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true });
      Object.defineProperty(e, 'ctrlKey', { value: ctrlKey });
      return e;
    };
    await act(() => {
      columns.dispatchEvent(wheel(true));
    });
    expect(stored).toEqual({ zoom: 60, other: 'kept' });
    await act(() => {
      columns.dispatchEvent(wheel(false));
    });
    expect(stored).toEqual({ zoom: 60, other: 'kept' }); // a plain wheel scrolls, no zoom
  });
});
