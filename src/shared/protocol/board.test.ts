import { describe, expect, it } from 'vitest';
import { parseBoardHostMessage, parseBoardWebviewMessage } from './board';

describe('board protocol guards', () => {
  it('accepts move and open, rejects malformed or unknown messages', () => {
    expect(parseBoardWebviewMessage({ type: 'move', requestId: 1, itemId: 'shop/a', columnId: 'review' }).ok).toBe(
      true,
    );
    expect(parseBoardWebviewMessage({ type: 'open', itemId: 'shop/a' }).ok).toBe(true);
    expect(parseBoardWebviewMessage({ type: 'move', requestId: 1, itemId: '', columnId: 'review' }).ok).toBe(false);
    expect(parseBoardWebviewMessage({ type: 'move', requestId: 1, itemId: 'a', columnId: 'b', extra: 1 }).ok).toBe(
      false,
    );
    expect(parseBoardWebviewMessage({ type: 'drop' }).ok).toBe(false);
    expect(parseBoardWebviewMessage(null).ok).toBe(false);
  });

  it('validates models and colors', () => {
    const card = {
      id: 'shop/a',
      projectSlug: 'shop',
      projectName: 'Shop',
      title: 'A',
      labels: [],
      sessionCount: 0,
    };
    const column = { id: 'new', name: 'New', unknown: false, done: false, cards: [card] };
    expect(parseBoardHostMessage({ type: 'model', model: { columns: [column] } }).ok).toBe(true);
    const badColor = { ...column, cards: [{ ...card, color: 'red;background:url(x)' }] };
    expect(parseBoardHostMessage({ type: 'model', model: { columns: [badColor] } }).ok).toBe(false);
    expect(parseBoardHostMessage({ type: 'moveResult', requestId: 2, ok: false, error: 'locked' }).ok).toBe(true);
    const live = { ...card, live: 'needs-input', suggest: { columnId: 'review', phaseName: 'Review' } };
    expect(parseBoardHostMessage({ type: 'model', model: { columns: [{ ...column, cards: [live] }] } }).ok).toBe(true);
    expect(
      parseBoardHostMessage({ type: 'model', model: { columns: [{ ...column, cards: [{ ...card, live: 'busy' }] }] } })
        .ok,
    ).toBe(false);
  });

  it('validates the filter both ways', () => {
    const filter = { project: 'shop', label: 'backend', text: 'x', showDone: true };
    expect(parseBoardWebviewMessage({ type: 'filter', filter }).ok).toBe(true);
    expect(parseBoardHostMessage({ type: 'filter', filter: { text: '', showDone: false } }).ok).toBe(true);
    expect(parseBoardWebviewMessage({ type: 'filter', filter: { ...filter, project: '' } }).ok).toBe(false);
    expect(parseBoardWebviewMessage({ type: 'filter', filter: { text: 'x' } }).ok).toBe(false);
    expect(parseBoardWebviewMessage({ type: 'filter', filter: { ...filter, provider: 'copilot' } }).ok).toBe(false);
    expect(parseBoardWebviewMessage({ type: 'openChat', itemId: 'shop/1' }).ok).toBe(true);
    expect(parseBoardWebviewMessage({ type: 'newSession', itemId: 'shop/1' }).ok).toBe(true);
  });
});
