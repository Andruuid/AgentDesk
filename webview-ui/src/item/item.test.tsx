import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ItemHostToWebview, ItemView, ItemWebviewToHost } from '../../../src/shared/protocol/item';
import { ItemApp, formatSize } from './ItemApp';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const view: ItemView = {
  id: 'shop/SHOP-482-checkout',
  projectName: 'Shop',
  color: '#F0883E',
  key: 'SHOP-482',
  title: 'Checkout discount codes',
  phase: 'Implementation',
  labels: [{ name: 'backend', color: '#58A6FF' }],
  archived: false,
  notes: '# Plan\n\nSupport <b>codes</b>.\n\n```ts\nconst a = 1;\n```\n',
  branch: 'feature/shop-482',
  contextFiles: [{ name: 'spec.pdf', size: 2048 }],
  pins: [],
  sessions: [
    {
      file: 'C:\\v\\s\\a.md',
      title: 'Discount API',
      provider: 'copilot',
      status: 'idle',
      updated: '2026-11-01T10:00:00.000Z',
      live: 'running',
    },
  ],
};

let container: HTMLDivElement;
let root: Root;
let posted: ItemWebviewToHost[];

function send(msg: ItemHostToWebview): void {
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { data: msg }));
  });
}

beforeEach(() => {
  posted = [];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(<ItemApp post={(m) => posted.push(m)} />));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const button = (text: string): HTMLButtonElement =>
  [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(text))!;

describe('ItemApp', () => {
  it('says ready, then renders notes, context files, sessions and branch', () => {
    expect(posted).toEqual([{ type: 'ready' }]);
    send({ type: 'view', view });
    const text = container.textContent ?? '';
    expect(container.querySelector('h1')?.textContent).toBe('Checkout discount codes');
    expect(container.querySelector('.md h1')?.textContent).toBe('Plan');
    // html: false — raw HTML in the notes is shown as text, never parsed.
    expect(container.querySelector('.md b')).toBeNull();
    expect(text).toContain('<b>codes</b>');
    expect(container.querySelector('.code-block')).not.toBeNull();
    expect(text).toContain('spec.pdf');
    expect(text).toContain('2.0 KB');
    expect(text).toContain('Discount API');
    expect(container.querySelector('.live-running')).not.toBeNull();
    expect(text).toContain('feature/shop-482');
  });

  it('says "No handoff yet" without a handoff and renders one when present', () => {
    send({ type: 'view', view });
    expect(container.textContent).toContain('No handoff yet');
    send({ type: 'view', view: { ...view, handoff: '## Next steps\n- ship it' } });
    expect(container.textContent).not.toContain('No handoff yet');
    expect([...container.querySelectorAll('.md h2')].map((h) => h.textContent)).toContain('Next steps');
  });

  it('Continue posts continue; a file touched by 2 sessions is listed once and opens (S-26 AC4, AC5)', () => {
    send({
      type: 'view',
      view: {
        ...view,
        filesTouched: [
          {
            label: 'src\\checkout.ts',
            path: 'C:\\repo\\src\\checkout.ts',
            sessions: [
              { file: 'C:\\v\\s\\b.md', title: 'Rounding' },
              { file: 'C:\\v\\s\\a.md', title: 'Discount API' },
            ],
          },
          { label: 'lost.ts', sessions: [{ file: 'C:\\v\\s\\a.md', title: 'Discount API' }] },
        ],
      },
    });
    const text = container.textContent ?? '';
    expect(text.split('src\\checkout.ts')).toHaveLength(2);
    expect(text).toContain('2 sessions: Rounding, Discount API');
    act(() => button('src\\checkout.ts').click());
    act(() => button('Continue').click());
    expect(button('lost.ts')).toBeUndefined(); // no path: not openable
    expect(posted.slice(1)).toEqual([
      { type: 'openTouchedFile', path: 'C:\\repo\\src\\checkout.ts' },
      { type: 'continue' },
    ]);
  });

  it('opens a session row, edits notes and maps the code toolbar to the item protocol', () => {
    send({ type: 'view', view });
    act(() => button('Discount API').click());
    act(() => button('Edit Notes').click());
    act(() => button('Copy').click());
    act(() => button('Insert at Cursor').click());
    expect(posted.slice(1)).toEqual([
      { type: 'openSession', file: 'C:\\v\\s\\a.md' },
      { type: 'editNotes' },
      { type: 'copyCode', code: 'const a = 1;' },
      { type: 'insertCode', code: 'const a = 1;' },
    ]);
  });

  it('adds files, pins and unpins context files and shows missing pins (S-13)', () => {
    send({
      type: 'view',
      view: {
        ...view,
        contextFiles: [
          { name: 'spec.pdf', size: 2048, pinned: false },
          { name: 'ticket.md', size: 10, pinned: true },
        ],
        pins: [
          { pin: 'vault:context/ticket.md', label: 'context/ticket.md', missing: false },
          { pin: 'repo:shop-api/docs/gone.md', label: 'shop-api/docs/gone.md', missing: true },
        ],
      },
    });
    expect(container.querySelectorAll('.pin-missing')).toHaveLength(1);
    expect(container.querySelector('.pin-missing')?.textContent).toContain('missing');
    act(() => button('Add Files…').click());
    const toggles = [...container.querySelectorAll<HTMLButtonElement>('button.pin-toggle')];
    act(() => toggles[0]!.click()); // spec.pdf: Pin
    act(() => toggles[1]!.click()); // ticket.md: Unpin
    act(() => toggles[3]!.click()); // missing repo pin: Unpin
    expect(posted.slice(1)).toEqual([
      { type: 'addFiles' },
      { type: 'pinContextFile', name: 'spec.pdf' },
      { type: 'unpin', pin: 'vault:context/ticket.md' },
      { type: 'unpin', pin: 'repo:shop-api/docs/gone.md' },
    ]);
  });

  it('shows empty states and the gone notice, and ignores malformed messages', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    send({ type: 'view', view: { ...view, notes: '', contextFiles: [], sessions: [], branch: undefined } });
    const text = container.textContent ?? '';
    expect(text).toContain('No notes yet.');
    expect(text).toContain('No context files.');
    expect(text).toContain('No sessions yet.');
    expect(text).toContain('No branch or worktree.');
    send({ type: 'bogus' } as never);
    expect(container.textContent).toContain('No notes yet.');
    send({ type: 'gone' });
    expect(container.textContent).toContain('no longer in the vault');
  });
});

describe('formatSize', () => {
  it.each([
    [0, '0 B'],
    [1023, '1023 B'],
    [1536, '1.5 KB'],
    [50 * 1024 * 1024, '50 MB'],
  ])('%d → %s', (n, s) => expect(formatSize(n)).toBe(s));
});

describe.each(['webview-ui/src/item/item.css', 'webview-ui/src/shared/markdown.css'])('%s', (file) => {
  it('takes every color from --vscode-* variables', () => {
    const css = readFileSync(join(process.cwd(), file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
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
