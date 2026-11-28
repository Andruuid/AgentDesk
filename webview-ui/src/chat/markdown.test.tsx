import hljs from 'highlight.js/lib/common';
import { act } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebviewToHost } from '../../../src/shared/protocol/chat';
import { PostContext } from './CodeBlock';
import { Markdown } from './Markdown';
import { md, parseBlocks } from './mdBlocks';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let posted: WebviewToHost[];

function render(text: string): void {
  act(() =>
    root.render(
      <PostContext.Provider value={(m) => posted.push(m)}>
        <Markdown text={text} />
      </PostContext.Provider>,
    ),
  );
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  posted = [];
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe('Markdown rendering', () => {
  it('renders markdown', () => {
    render('# Title\n\nSome **bold** and `code`.\n\n- a\n- b');
    expect(container.querySelector('h1')?.textContent).toBe('Title');
    expect(container.querySelector('strong')?.textContent).toBe('bold');
    expect(container.querySelectorAll('li')).toHaveLength(2);
  });

  it('escapes raw HTML such as <img onerror>, in text and in code', () => {
    const evil = '<img src=x onerror="alert(1)">';
    render(`Look: ${evil}\n\n${evil}\n\n\`\`\`html\n${evil}\n\`\`\`\n\n- ${evil}\n\n[x](javascript:alert(1))`);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('[onerror]')).toBeNull();
    expect(container.querySelector('a[href^="javascript"]')).toBeNull();
    expect(container.innerHTML).toContain('&lt;img src=x onerror=');
    expect(container.textContent).toContain(evil);
  });

  it('highlights code blocks and offers Copy and Insert at Cursor', () => {
    render('```ts\nconst a = 1;\n```');
    const code = container.querySelector('pre code');
    expect(code?.querySelector('.hljs-keyword')?.textContent).toBe('const');
    const [copy, insert] = [...container.querySelectorAll<HTMLButtonElement>('button.code-action')];
    act(() => copy!.click());
    act(() => insert!.click());
    expect(posted).toEqual([
      { type: 'copyCode', code: 'const a = 1;' },
      { type: 'insertCode', code: 'const a = 1;' },
    ]);
    expect(copy!.textContent).toBe('Copied');
  });

  it('re-renders only the last block while a reply streams', () => {
    const renderSpy = vi.spyOn(md.renderer, 'render');
    const hlSpy = vi.spyOn(hljs, 'highlight');
    const head = 'First paragraph.\n\n```js\nlet x = 1;\n```\n\nSecond paragraph.\n\nThird, still';
    render(head);
    expect(renderSpy).toHaveBeenCalledTimes(3);
    expect(hlSpy).toHaveBeenCalledTimes(1);
    const firstP = container.querySelector('p');

    renderSpy.mockClear();
    hlSpy.mockClear();
    render(`${head} streaming`);
    render(`${head} streaming more`);
    expect(renderSpy).toHaveBeenCalledTimes(2);
    expect(renderSpy.mock.calls.every(([tokens]) => tokens.some((t) => t.content.startsWith('Third')))).toBe(true);
    expect(hlSpy).not.toHaveBeenCalled();
    expect(container.querySelector('p')).toBe(firstP);
    expect(container.textContent).toContain('Third, still streaming more');
  });
});

describe('parseBlocks', () => {
  it('splits top-level blocks and keeps fences as code blocks', () => {
    const blocks = parseBlocks('a\r\n\r\n```py\nprint(1)\n```\r\n\r\n> q\n> r');
    expect(blocks.map((b) => b.kind)).toEqual(['html', 'code', 'html']);
    expect(blocks[1]).toMatchObject({ kind: 'code', lang: 'py', code: 'print(1)' });
    expect(blocks[2]!.source).toBe('> q\n> r');
  });

  it('treats an unclosed fence while streaming as a code block', () => {
    const blocks = parseBlocks('Intro\n\n```ts\nconst a');
    expect(blocks.at(-1)).toMatchObject({ kind: 'code', lang: 'ts', code: 'const a' });
  });
});
