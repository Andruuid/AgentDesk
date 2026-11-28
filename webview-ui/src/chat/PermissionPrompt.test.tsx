import { act } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StreamEvent, WebviewToHost } from '../../../src/shared/protocol/chat';
import { type ChatState, chatReducer, initialChatState } from './chatReducer';
import { PostContext } from './CodeBlock';
import { PermissionPrompt } from './PermissionPrompt';
import { ToolCall } from './ToolCall';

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

const permissionEvent = {
  type: 'permission' as const,
  requestId: 's1:p1',
  callId: 'c1',
  kind: 'edit' as const,
  title: 'Edit src/a.ts',
  detail: '+1 −1 lines',
  path: 'C:\\repo\\src\\a.ts',
  diff: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n',
  canAlwaysAllow: true,
};

function stream(state: ChatState, ...events: StreamEvent[]): ChatState {
  return chatReducer(state, { type: 'stream', events });
}

describe('chatReducer: tools and permissions (S-22)', () => {
  it('a tool call is one entry that its result completes', () => {
    let s = stream(initialChatState, {
      type: 'toolCall',
      callId: 'c1',
      tool: 'read_file',
      kind: 'read',
      title: 'Read a.ts',
      input: { path: 'a.ts' },
    });
    expect(s.messages.at(-1)).toMatchObject({ id: 'tool:c1', role: 'tool', tool: { status: 'running' } });
    s = stream(s, { type: 'toolResult', callId: 'c1', ok: true, output: 'content' });
    expect(s.messages).toHaveLength(1);
    expect(s.messages[0]!.tool).toMatchObject({ status: 'ok', output: 'content' });
  });

  it('a prompt is answered by permissionResolved; a rule approval adds an answered entry', () => {
    let s = stream(initialChatState, permissionEvent);
    expect(s.messages.at(-1)!.permission).toMatchObject({ state: 'pending', diff: permissionEvent.diff });
    // Re-sent after a webview reload: still one entry.
    s = stream(s, permissionEvent);
    expect(s.messages).toHaveLength(1);
    s = stream(s, { type: 'permissionResolved', requestId: 's1:p1', decision: 'allowAlways', by: 'user' });
    expect(s.messages[0]!.permission).toMatchObject({ state: 'allowAlways', by: 'user' });
    s = stream(s, {
      type: 'permissionResolved',
      requestId: 's1:p2',
      decision: 'allow',
      by: 'rule',
      kind: 'edit',
      title: 'Edit b.ts',
    });
    expect(s.messages.at(-1)!.permission).toMatchObject({ state: 'allow', by: 'rule', title: 'Edit b.ts' });
  });

  it('saved tool and permission turns come back from init', () => {
    const s = chatReducer(initialChatState, {
      type: 'init',
      sessionId: 's1',
      providerLabel: 'Copilot',
      history: [
        {
          role: 'tool',
          text: 'Read a.ts',
          tool: { callId: 'c1', tool: 'read_file', kind: 'read', title: 'Read a.ts', ok: true, output: 'x' },
        },
        { role: 'permission', text: 'Edit a.ts', permission: { decision: 'deny', by: 'user' } },
      ],
    });
    expect(s.messages[0]).toMatchObject({ id: 'tool:c1', tool: { status: 'ok' } });
    expect(s.messages[1]!.permission).toMatchObject({ state: 'deny' });
  });
});

describe('PermissionPrompt', () => {
  it('shows the diff and posts Approve / Deny / Always once', () => {
    const post = vi.fn<(m: WebviewToHost) => void>();
    const entry = stream(initialChatState, permissionEvent).messages[0]!.permission!;
    act(() =>
      root.render(
        <PostContext.Provider value={post}>
          <PermissionPrompt permission={entry} />
        </PostContext.Provider>,
      ),
    );
    expect(container.querySelector('.diff-add')?.textContent).toBe('+new');
    const buttons = [...container.querySelectorAll('button')];
    expect(buttons.map((b) => b.textContent)).toEqual(['Approve', 'Deny', 'Always for this session']);
    act(() => buttons[2]!.click());
    act(() => buttons[0]!.click());
    expect(post).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledWith({ type: 'permission', requestId: 's1:p1', decision: 'allowAlways' });
  });

  it('hides Always for a flagged request and shows the decision once answered', () => {
    const flagged = { ...permissionEvent, canAlwaysAllow: false, flag: 'writes into the vault' };
    let s = stream(initialChatState, flagged);
    act(() => root.render(<PermissionPrompt permission={s.messages[0]!.permission!} />));
    expect(container.querySelector('.permission-flag')?.textContent).toBe('writes into the vault');
    expect([...container.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Approve', 'Deny']);
    s = stream(s, { type: 'permissionResolved', requestId: 's1:p1', decision: 'deny', by: 'user' });
    act(() => root.render(<PermissionPrompt permission={s.messages[0]!.permission!} />));
    expect(container.querySelector('button')).toBeNull();
    expect(container.querySelector('.permission-state')?.textContent).toBe('Denied');
  });
});

describe('ToolCall', () => {
  it('is collapsed and shows input and output when expanded', () => {
    act(() =>
      root.render(
        <ToolCall
          tool={{
            callId: 'c1',
            tool: 'read_file',
            kind: 'read',
            title: 'Read a.ts',
            input: { path: 'a.ts' },
            status: 'ok',
            output: 'hello',
          }}
        />,
      ),
    );
    const details = container.querySelector('details')!;
    expect(details.open).toBe(false);
    expect(details.querySelector('summary')?.textContent).toContain('Read a.ts');
    expect([...details.querySelectorAll('pre')].map((p) => p.textContent)).toEqual(['{\n  "path": "a.ts"\n}', 'hello']);
  });
});
