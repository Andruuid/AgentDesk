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
    const card = { id: 'shop/a', projectSlug: 'shop', projectName: 'Shop', title: 'A', labels: [] };
    const column = { id: 'new', name: 'New', unknown: false, cards: [card] };
    expect(parseBoardHostMessage({ type: 'model', model: { columns: [column] } }).ok).toBe(true);
    const badColor = { ...column, cards: [{ ...card, color: 'red;background:url(x)' }] };
    expect(parseBoardHostMessage({ type: 'model', model: { columns: [badColor] } }).ok).toBe(false);
    expect(parseBoardHostMessage({ type: 'moveResult', requestId: 2, ok: false, error: 'locked' }).ok).toBe(true);
  });
});
