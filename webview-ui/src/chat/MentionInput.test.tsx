import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HostToWebview, WebviewToHost } from '../../../src/shared/protocol/chat';
import { ChatApp } from './ChatApp';
import { chatReducer, initialChatState } from './chatReducer';
import { tokenAt } from './MentionInput';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let posted: WebviewToHost[];

const host = (msg: HostToWebview) =>
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { data: msg }));
  });
const textarea = () => container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!;

async function type(text: string): Promise<void> {
  const t = textarea();
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(t, text);
    t.setSelectionRange(text.length, text.length);
    t.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function key(k: string): Promise<void> {
  await act(() => {
    textarea().dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  });
}

const queries = () => posted.filter((m) => m.type === 'mentionQuery');

beforeEach(async () => {
  posted = [];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => root.render(<ChatApp post={(m) => posted.push(m)} />));
  await host({ type: 'init', sessionId: 's1', providerLabel: 'Echo' });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('MentionInput', () => {
  it('finds the token before the caret', () => {
    expect(tokenAt('see @chec', 9)).toEqual({ kind: 'file', text: 'chec', start: 4, end: 9 });
    expect(tokenAt('#tic', 4)).toMatchObject({ kind: 'context', text: 'tic', start: 0 });
    expect(tokenAt('mail a@b', 8)).toBeUndefined();
    expect(tokenAt('@done ', 6)).toBeUndefined();
  });

  it('asks for @ suggestions, picks one with the keyboard and sends it as a chip', async () => {
    await type('look at @chec');
    expect(queries().at(-1)).toEqual({ type: 'mentionQuery', kind: 'file', text: 'chec', requestId: 1 });
    await host({
      type: 'mentionResults',
      requestId: 1,
      kind: 'file',
      items: [
        { path: 'src/checkout.ts', label: 'checkout.ts', detail: 'src' },
        { path: 'docs/checkout.md', label: 'checkout.md', detail: 'docs' },
      ],
    });
    const options = [...container.querySelectorAll('[role="option"]')];
    expect(options.map((o) => o.textContent)).toEqual(['checkout.tssrc', 'checkout.mddocs']);
    await key('ArrowDown');
    await key('ArrowUp');
    await key('Enter');
    expect(textarea().value).toBe('look at @src/checkout.ts ');
    expect(container.querySelector('[role="listbox"]')).toBeNull();
    expect(container.querySelector('.mention-input .mention-chip')?.textContent).toContain('@src/checkout.ts');
    expect(posted.some((m) => m.type === 'send')).toBe(false);

    await key('Enter');
    expect(posted.at(-1)).toEqual({
      type: 'send',
      text: 'look at @src/checkout.ts ',
      mentions: [{ kind: 'file', path: 'src/checkout.ts' }],
    });
    const sent = container.querySelector('.msg-user .mention-chip');
    expect(sent?.textContent).toBe('@src/checkout.ts');
    expect(container.querySelector('.mention-input .mention-chip')).toBeNull();
  });

  it('shows "No work item" for # in an Inbox session, disables unattachable files, and closes on Escape', async () => {
    await type('#');
    expect(queries().at(-1)).toMatchObject({ kind: 'context', text: '' });
    await host({ type: 'mentionResults', requestId: 1, kind: 'context', items: [], empty: 'No work item' });
    expect(container.querySelector('.mention-empty')?.textContent).toBe('No work item');

    await type('#sp');
    await host({
      type: 'mentionResults',
      requestId: 2,
      kind: 'context',
      items: [{ path: 'spec.pdf', label: 'spec.pdf', disabledReason: 'PDF: not attachable yet' }],
    });
    expect(container.querySelector('[aria-disabled="true"]')?.textContent).toContain('PDF: not attachable yet');
    await key('Enter');
    expect(textarea().value).toBe('#sp');
    await key('Escape');
    expect(container.querySelector('.mention-popup')).toBeNull();
  });

  it('shows the chips of attached files on a reopened session', () => {
    const s = chatReducer(initialChatState, {
      type: 'init',
      sessionId: 's',
      providerLabel: 'p',
      history: [{ role: 'user', text: 'hi', attachments: ['#ticket.md'] }],
    });
    expect(s.messages[0]).toMatchObject({ role: 'user', attachments: ['#ticket.md'] });
  });
});
