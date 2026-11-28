import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { parseHostMessage, parseWebviewMessage } from '../../../src/shared/protocol/chat';
import { chatReducer, initialChatState } from './chatReducer';
import { FilesTouched } from './FilesTouched';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('files-touched chips', () => {
  it('shows one chip per file and asks the host to open the clicked one', () => {
    const msg = parseHostMessage({
      type: 'filesTouched',
      files: [
        { id: 'src/a.ts', label: 'src\\a.ts' },
        { id: 'new.ts', label: 'new.ts', created: true },
      ],
    });
    expect(msg.ok).toBe(true);
    if (!msg.ok || msg.message.type !== 'filesTouched') return;
    const state = chatReducer(initialChatState, msg.message);
    const opened: string[] = [];
    const container = document.createElement('div');
    const root = createRoot(container);
    act(() => root.render(<FilesTouched files={state.filesTouched} onOpen={(f) => opened.push(f)} />));
    const chips = [...container.querySelectorAll('button.file-chip')];
    expect(chips.map((c) => c.textContent)).toEqual(['a.ts', 'new.tsnew']);
    expect(container.textContent).toContain('2 files touched');
    act(() => (chips[0] as HTMLButtonElement).click());
    expect(opened).toEqual(['src/a.ts']);
    expect(parseWebviewMessage({ type: 'openFileTouched', file: opened[0] }).ok).toBe(true);
    act(() => root.unmount());
  });

  it('renders nothing before any file was touched', () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    act(() => root.render(<FilesTouched files={[]} onOpen={() => undefined} />));
    expect(container.innerHTML).toBe('');
    act(() => root.unmount());
  });
});
