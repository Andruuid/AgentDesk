import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MODE_CHOICES } from '../../../src/shared/protocol/chat';
import { chatReducer, initialChatState } from './chatReducer';
import { nextMode } from './Composer';

describe('chatReducer', () => {
  it('streams deltas into one message and replaces them with the final text', () => {
    let s = chatReducer(initialChatState, { type: 'userSent', text: 'hello' });
    s = chatReducer(s, {
      type: 'stream',
      events: [
        { type: 'turnStart', turnId: 't1' },
        { type: 'textDelta', messageId: 'm1', text: 'echo: ' },
      ],
    });
    s = chatReducer(s, { type: 'stream', events: [{ type: 'textDelta', messageId: 'm1', text: 'hel' }] });
    expect(s.messages.at(-1)).toMatchObject({ role: 'assistant', text: 'echo: hel', streaming: true });
    s = chatReducer(s, {
      type: 'stream',
      events: [
        { type: 'message', messageId: 'm1', text: 'echo: hello' },
        { type: 'done', reason: 'completed' },
      ],
    });
    expect(s.busy).toBe(false);
    expect(s.messages.map((m) => [m.role, m.text, !!m.streaming])).toEqual([
      ['user', 'hello', false],
      ['assistant', 'echo: hello', false],
    ]);
  });

  it('shows errors as notices and ends the turn', () => {
    const s = chatReducer(
      { ...initialChatState, busy: true },
      { type: 'stream', events: [{ type: 'error', code: 'network', message: 'offline', retryable: true }] },
    );
    expect(s.busy).toBe(false);
    expect(s.messages.at(-1)).toMatchObject({ role: 'notice', level: 'error', text: 'offline' });
    expect(s.status).toBe('error');
    expect(chatReducer(s, { type: 'stream', events: [{ type: 'turnStart', turnId: 't2' }] }).status).toBe('running');
  });

  it('keeps the partial text on Stop and shows host notices', () => {
    let s = chatReducer(initialChatState, { type: 'userSent', text: 'hi' });
    s = chatReducer(s, {
      type: 'stream',
      events: [
        { type: 'textDelta', messageId: 'm1', text: 'part' },
        { type: 'message', messageId: 'm1', text: 'part' },
        { type: 'done', reason: 'aborted', text: 'part' },
      ],
    });
    expect(s.messages.map((m) => m.text)).toEqual(['hi', 'part', 'Stopped.']);
    expect(s.status).toBe('idle');
    s = chatReducer(s, { type: 'notice', level: 'info', text: 'No editor is open.' });
    expect(s.messages.at(-1)).toMatchObject({ role: 'notice', level: 'info', text: 'No editor is open.' });
  });
});

describe('chatReducer: saved sessions (S-19)', () => {
  it('init shows the saved turns, title and read-only mode; title updates the header', () => {
    let s = chatReducer(initialChatState, {
      type: 'init',
      sessionId: 's1',
      providerLabel: 'Echo',
      title: 'Discount rules',
      readOnly: true,
      history: [
        { role: 'user', text: 'q' },
        { role: 'assistant', text: 'a' },
        { role: 'notice', text: 'Stopped.', level: 'info' },
      ],
    });
    expect(s.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'q'],
      ['assistant', 'a'],
      ['notice', 'Stopped.'],
    ]);
    expect(s.readOnly).toBe(true);
    s = chatReducer(s, { type: 'title', title: 'Renamed' });
    expect(s.title).toBe('Renamed');
  });

  it('renders provider notices from the stream', () => {
    const s = chatReducer(initialChatState, {
      type: 'stream',
      events: [{ type: 'notice', level: 'warning', text: 'Older turns were left out.', code: 'historyTrimmed' }],
    });
    expect(s.messages.at(-1)).toMatchObject({ role: 'notice', level: 'warning' });
  });
});

describe('chat.css', () => {
  it('takes every color from --vscode-* variables', () => {
    const css = readFileSync(join(process.cwd(), 'webview-ui/src/chat/chat.css'), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    // No literal colors at all: hex, rgb/hsl functions or named colors other than transparent/inherit.
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|\b(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/i);
    const colorProps =
      css.match(/(^|[\s;{])(color|background(-color)?|border(-(?!collapse)\w+)?|outline(-color)?)\s*:[^;]+/g) ?? [];
    for (const decl of colorProps) {
      const value = decl.split(':').slice(1).join(':');
      const stripped = value.replace(/var\(--vscode-[\w-]+(,\s*(var\(--vscode-[\w-]+\)|transparent))?\)/g, '');
      expect(stripped, decl.trim()).not.toMatch(/\b(?!(solid|none|transparent|inherit|px|\d))[a-z]{3,}\b/i);
    }
  });
});

describe('modes and plan approval', () => {
  it('shows a plan card, collapses it on answer and follows the approved mode', () => {
    let s = chatReducer(initialChatState, {
      type: 'mode',
      mode: 'plan',
      choices: MODE_CHOICES.map((id) => ({ id, available: true })),
    });
    s = chatReducer(s, { type: 'stream', events: [{ type: 'planApproval', requestId: 'p1', plan: '1. edit a.ts' }] });
    expect(s.messages.at(-1)).toMatchObject({ role: 'plan', plan: { state: 'pending', plan: '1. edit a.ts' } });
    s = chatReducer(s, {
      type: 'stream',
      events: [{ type: 'planResolved', requestId: 'p1', decision: 'approveAcceptEdits' }],
    });
    expect(s.messages.at(-1)!.plan!.state).toBe('approveAcceptEdits');
    expect(s.mode!.mode).toBe('acceptEdits');
  });

  it('Shift+Tab order skips modes the provider cannot do', () => {
    const choices = MODE_CHOICES.map((id) => ({ id, available: id !== 'plan' }));
    expect(nextMode({ mode: 'acceptEdits', choices })).toBe('bypass');
    expect(nextMode({ mode: 'bypass', choices })).toBe('default');
    expect(nextMode({ mode: 'default', choices: [] })).toBeUndefined();
  });
});
