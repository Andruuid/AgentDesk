import { act } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BoardCard, BoardHostToWebview, BoardModel, BoardWebviewToHost } from '../../../src/shared/protocol/board';
import { BoardApp } from './BoardApp';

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
    {
      id: 'implementation',
      name: 'Implementation',
      unknown: false,
      done: false,
      cards: [
        card('shop/482', {
          key: 'SHOP-482',
          title: 'Discount codes',
          labels: [{ name: 'backend' }],
          branch: 'feature/shop-482',
          sessionCount: 2,
          providers: ['claude-code', 'copilot'],
          live: 'running',
        }),
        card('web/1', {
          projectSlug: 'web',
          projectName: 'Web',
          title: 'Landing',
          providers: ['copilot'],
          suggest: { columnId: 'review', phaseName: 'Review' },
        }),
      ],
    },
    { id: 'review', name: 'Review', unknown: false, done: false, cards: [] },
    { id: 'done', name: 'Done', unknown: false, done: true, cards: [card('shop/1', { title: 'Old' })] },
  ],
};

let container: HTMLDivElement;
let root: Root;
let posted: BoardWebviewToHost[];

const send = (msg: BoardHostToWebview) =>
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { data: msg }));
  });
const shown = () => [...container.querySelectorAll('[data-item-id]')].map((e) => e.getAttribute('data-item-id'));
const el = <T extends Element>(selector: string) => container.querySelector<T>(selector)!;

async function choose(label: string, value: string): Promise<void> {
  const select = el<HTMLSelectElement>(`select[aria-label="${label}"]`);
  await act(() => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

async function type(text: string): Promise<void> {
  const input = el<HTMLInputElement>('input[aria-label="Search"]');
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(async () => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  posted = [];
  await act(() => root.render(<BoardApp post={(m) => posted.push(m)} />));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('board cards and filter bar', () => {
  it('shows branch, session count and the live dot; Done cards hidden by default', async () => {
    await send({ type: 'model', model });
    const c = el<HTMLElement>('[data-item-id="shop/482"]');
    expect(c.textContent).toContain('feature/shop-482');
    expect(c.textContent).toContain('2 sessions');
    expect(c.querySelector('.card-live-running')?.getAttribute('aria-label')).toBe('Running');
    expect(shown()).toEqual(['shop/482', 'web/1']);
    expect(el('[data-column-id="done"]').textContent).toContain('1 done card hidden');
  });

  it('restores the persisted filter sent by the host', async () => {
    await send({ type: 'filter', filter: { project: 'web', text: '', showDone: true } });
    await send({ type: 'model', model });
    expect(shown()).toEqual(['web/1']);
    expect(el<HTMLSelectElement>('select[aria-label="Project"]').value).toBe('web');
  });

  it('filters by project, label, provider and text, posting each change for persistence', async () => {
    await send({ type: 'model', model });
    await choose('Provider', 'claude-code');
    expect(shown()).toEqual(['shop/482']);
    expect(posted.at(-1)).toEqual({ type: 'filter', filter: { provider: 'claude-code', text: '', showDone: false } });
    await choose('Provider', '');
    await choose('Project', 'shop');
    await choose('Label', 'backend');
    expect(shown()).toEqual(['shop/482']);
    await type('nomatch');
    await send({ type: 'searchResult', requestId: 1, query: 'nomatch', itemIds: [], notReady: false });
    expect(shown()).toEqual([]);
    expect(posted.at(-1)).toEqual({
      type: 'filter',
      filter: { project: 'shop', label: 'backend', text: 'nomatch', showDone: false },
    });
    await act(() => el<HTMLInputElement>('.filter-done input').click());
    await act(() => [...container.querySelectorAll('button')].find((b) => b.textContent === 'Clear')!.click());
    expect(shown()).toEqual(['shop/482', 'web/1', 'shop/1']);
  });

  it('moves the card only when the review hint is clicked', async () => {
    await send({ type: 'model', model });
    expect(posted.some((m) => m.type === 'move')).toBe(false);
    const hint = el<HTMLButtonElement>('[data-item-id="web/1"] .card-hint');
    expect(hint.textContent).toBe('Move to Review?');
    await act(() => hint.click());
    expect(posted.filter((m) => m.type === 'move' || m.type === 'open')).toEqual([
      { type: 'move', requestId: 1, itemId: 'web/1', columnId: 'review' },
    ]);
    expect(el('[data-column-id="review"]').querySelector('[data-item-id="web/1"]')).not.toBeNull();
  });
});
