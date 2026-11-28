import { act } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseHostMessage, type VaultCopyView, type WebviewToHost } from '../../../src/shared/protocol/chat';
import { chatReducer, initialChatState } from './chatReducer';
import { PostContext } from './CodeBlock';
import { VaultCopyNotice } from './VaultCopyNotice';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const notice: VaultCopyView = {
  id: 'vault:1',
  path: 'docs\ticket.md',
  reason: 'copies vault file ticket.md',
  state: 'pending',
};

describe('vault-copy notice (S-24)', () => {
  it('is added once and updated in place by id', () => {
    expect(parseHostMessage({ type: 'vaultCopy', notice }).ok).toBe(true);
    let s = chatReducer(initialChatState, { type: 'vaultCopy', notice });
    s = chatReducer(s, { type: 'vaultCopy', notice: { ...notice, state: 'kept' } });
    expect(s.messages).toHaveLength(1);
    expect(s.messages[0]!.vaultCopy?.state).toBe('kept');
  });

  it('shows the path in red with Delete File and Keep, then the outcome', () => {
    const post = vi.fn<(m: WebviewToHost) => void>();
    act(() =>
      root.render(
        <PostContext.Provider value={post}>
          <VaultCopyNotice notice={notice} />
        </PostContext.Provider>,
      ),
    );
    expect(container.querySelector('.vault-copy-title')?.textContent).toBe('vault content copied to docs\ticket.md');
    const buttons = [...container.querySelectorAll('button')];
    expect(buttons.map((b) => b.textContent)).toEqual(['Delete File', 'Keep']);
    act(() => buttons[0]!.click());
    expect(post).toHaveBeenCalledWith({ type: 'vaultCopyAction', id: 'vault:1', action: 'delete' });
    act(() =>
      root.render(
        <PostContext.Provider value={post}>
          <VaultCopyNotice notice={{ ...notice, state: 'deleted' }} />
        </PostContext.Provider>,
      ),
    );
    expect(container.querySelector('button')).toBeNull();
    expect(container.querySelector('.vault-copy-state')?.textContent).toBe('Moved to the trash.');
  });
});
