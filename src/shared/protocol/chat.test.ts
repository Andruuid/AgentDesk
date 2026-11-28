import { describe, expect, it } from 'vitest';
import { isStreamEvent, parseHostMessage, parseWebviewMessage } from './chat';

describe('chat protocol: webview → extension', () => {
  it('accepts the known messages', () => {
    expect(parseWebviewMessage({ type: 'ready' })).toEqual({ ok: true, message: { type: 'ready' } });
    expect(parseWebviewMessage({ type: 'send', text: ' hello ' })).toEqual({
      ok: true,
      message: { type: 'send', text: ' hello ' },
    });
    expect(parseWebviewMessage({ type: 'abort' }).ok).toBe(true);
    expect(parseWebviewMessage({ type: 'insertCode', code: 'const a = 1;' }).ok).toBe(true);
    expect(parseWebviewMessage({ type: 'copyCode', code: '' }).ok).toBe(true);
  });

  it.each([
    ['null', null],
    ['a string', 'send hello'],
    ['an unknown type', { type: 'deleteVault' }],
    ['a missing field', { type: 'send' }],
    ['a wrong field type', { type: 'send', text: 42 }],
    ['an empty prompt', { type: 'send', text: '   ' }],
    ['an extra field', { type: 'send', text: 'hi', path: 'C:\\' }],
    ['an oversized prompt', { type: 'send', text: 'x'.repeat(200_001) }],
    ['insertCode without code', { type: 'insertCode' }],
    ['insertCode with a target path', { type: 'insertCode', code: 'x', path: 'C://a.ts' }],
  ])('rejects %s with a readable error', (_name, raw) => {
    const r = parseWebviewMessage(raw);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.length).toBeGreaterThan(0);
  });
});

describe('chat protocol: extension → webview', () => {
  it('accepts init with saved history, title updates and notice events (S-19)', () => {
    expect(
      parseHostMessage({
        type: 'init',
        sessionId: 's1',
        providerLabel: 'Echo',
        title: 'T',
        readOnly: false,
        history: [{ role: 'notice', text: 'x', level: 'warning' }],
      }).ok,
    ).toBe(true);
    expect(parseHostMessage({ type: 'title', title: 'New' }).ok).toBe(true);
    expect(
      parseHostMessage({ type: 'stream', events: [{ type: 'notice', level: 'warning', text: 'trimmed' }] }).ok,
    ).toBe(true);
    expect(
      parseHostMessage({ type: 'init', sessionId: 's1', providerLabel: 'E', history: [{ role: 'x', text: '' }] }).ok,
    ).toBe(false);
    expect(isStreamEvent({ type: 'notice', level: 'info', text: 'n' })).toBe(true);
  });

  it('accepts a stream batch', () => {
    const r = parseHostMessage({
      type: 'stream',
      events: [
        { type: 'turnStart', turnId: 't1' },
        { type: 'textDelta', messageId: 'm1', text: 'echo: ' },
        { type: 'message', messageId: 'm1', text: 'echo: hello' },
        { type: 'done', reason: 'completed' },
      ],
    });
    expect(r.ok).toBe(true);
  });

  it('accepts a notice', () => {
    expect(parseHostMessage({ type: 'notice', level: 'info', text: 'No editor is open.' }).ok).toBe(true);
    expect(parseHostMessage({ type: 'notice', level: 'warn', text: 'x' }).ok).toBe(false);
  });

  it('rejects an event the webview does not know', () => {
    const r = parseHostMessage({ type: 'stream', events: [{ type: 'usage', inputTokens: 1 }] });
    expect(r.ok).toBe(false);
  });

  it('isStreamEvent picks the events the webview renders', () => {
    expect(isStreamEvent({ type: 'textDelta', messageId: 'm', text: 'x' })).toBe(true);
    expect(isStreamEvent({ type: 'status', text: 'thinking' })).toBe(false);
  });
});
