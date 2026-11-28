import { describe, expect, it } from 'vitest';
import { forWebview, isStreamEvent, parseHostMessage, parseWebviewMessage, WEBVIEW_OUTPUT_MAX } from './chat';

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

describe('chat protocol S-20', () => {
  it('accepts header, models, setModel and setDefaultModel', () => {
    expect(
      parseHostMessage({
        type: 'header',
        header: {
          project: {
            name: 'Shop',
            emoji: '🛒',
            colors: { light: '#1', dark: '#2', highContrast: '#3', highContrastLight: '#4' },
          },
          item: { key: 'SHOP-1', title: 'T' },
          phase: 'Review',
        },
      }).ok,
    ).toBe(true);
    expect(parseHostMessage({ type: 'header', header: {} }).ok).toBe(true);
    expect(
      parseHostMessage({ type: 'models', models: [{ id: 'a', label: 'A' }], current: 'a', canSetDefault: true }).ok,
    ).toBe(true);
    expect(parseHostMessage({ type: 'models', models: [] }).ok).toBe(false);
    expect(parseWebviewMessage({ type: 'setModel', model: 'gpt-4o' }).ok).toBe(true);
    expect(parseWebviewMessage({ type: 'setModel', model: '' }).ok).toBe(false);
    expect(parseWebviewMessage({ type: 'setDefaultModel', model: 'gpt-4o' }).ok).toBe(true);
  });
});

describe('chat protocol S-22', () => {
  it('accepts permission answers and tool / permission stream events', () => {
    expect(parseWebviewMessage({ type: 'permission', requestId: 's:p1', decision: 'allowAlways' }).ok).toBe(true);
    expect(parseWebviewMessage({ type: 'permission', requestId: 's:p1', decision: 'yes' }).ok).toBe(false);
    const r = parseHostMessage({
      type: 'stream',
      events: [
        { type: 'toolCall', callId: 'c1', tool: 'read_file', kind: 'read', title: 'Read a', input: { path: 'a' } },
        { type: 'toolResult', callId: 'c1', ok: true, output: 'x' },
        { type: 'permission', requestId: 'p1', kind: 'edit', title: 'Edit a', canAlwaysAllow: false, flag: 'vault' },
        { type: 'permissionResolved', requestId: 'p1', decision: 'deny', by: 'user' },
      ],
    });
    expect(r.ok).toBe(true);
  });

  it('forWebview cuts big tool output, input and diffs', () => {
    const big = 'x'.repeat(WEBVIEW_OUTPUT_MAX + 10);
    const out = forWebview({ type: 'toolResult', callId: 'c', ok: true, output: big });
    expect(out.type === 'toolResult' && out.output).toMatch(/\n… \(10 more characters in the transcript\)$/);
    const call = forWebview({
      type: 'toolCall',
      callId: 'c',
      tool: 't',
      kind: 'edit',
      title: 't',
      input: { content: big },
    });
    expect(call.type === 'toolCall' && typeof call.input).toBe('string');
    const small = { type: 'toolResult' as const, callId: 'c', ok: true, output: 'ok' };
    expect(forWebview(small)).toBe(small);
  });
});

describe('chat protocol: mentions (S-25)', () => {
  it('accepts mentions on send, mention queries and results; rejects bad ones', () => {
    expect(parseWebviewMessage({ type: 'send', text: 'hi', mentions: [{ kind: 'file', path: 'src/a.ts' }] }).ok).toBe(
      true,
    );
    expect(parseWebviewMessage({ type: 'send', text: 'hi', mentions: [{ kind: 'url', path: 'x' }] }).ok).toBe(false);
    expect(parseWebviewMessage({ type: 'mentionQuery', kind: 'context', text: 'tic', requestId: 3 }).ok).toBe(true);
    expect(parseWebviewMessage({ type: 'mentionQuery', kind: 'file', text: 'a', requestId: -1 }).ok).toBe(false);
    expect(
      parseHostMessage({
        type: 'mentionResults',
        requestId: 3,
        kind: 'context',
        items: [{ path: 'spec.pdf', label: 'spec.pdf', disabledReason: 'PDF: not attachable yet' }],
      }).ok,
    ).toBe(true);
    expect(
      parseHostMessage({ type: 'mentionResults', requestId: 1, kind: 'file', items: [], empty: 'No work item' }).ok,
    ).toBe(true);
  });
});

describe('provider switch, favourites and effort messages', () => {
  it('accepts setProvider / setEffort / toggleFavorite and rejects unknown values', () => {
    expect(parseWebviewMessage({ type: 'setProvider', provider: 'claude-code' }).ok).toBe(true);
    expect(parseWebviewMessage({ type: 'setProvider', provider: 'echo' }).ok).toBe(false);
    expect(parseWebviewMessage({ type: 'setEffort', effort: 'xhigh' }).ok).toBe(true);
    expect(parseWebviewMessage({ type: 'setEffort', effort: 'ultra' }).ok).toBe(false);
    expect(parseWebviewMessage({ type: 'toggleFavorite', model: 'opus' }).ok).toBe(true);
    expect(parseWebviewMessage({ type: 'toggleFavorite', model: 'opus', extra: 1 }).ok).toBe(false);
  });

  it('accepts providers, effort and models with favourites', () => {
    const choice = { id: 'copilot', label: 'Copilot', billing: 'copilot', available: false, reason: 'not signed in' };
    expect(parseHostMessage({ type: 'providers', current: 'copilot', choices: [choice], locked: false }).ok).toBe(true);
    expect(parseHostMessage({ type: 'effort', effort: 'default', available: false, reason: 'no' }).ok).toBe(true);
    expect(parseHostMessage({ type: 'effort', effort: 'max', available: true, note: 'n' }).ok).toBe(true);
    expect(parseHostMessage({ type: 'models', models: [], canSetDefault: false, favorites: ['a'] }).ok).toBe(true);
  });
});
