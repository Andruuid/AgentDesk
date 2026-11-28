import { act } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatHeader, type ChatHeaderProps } from './ChatHeader';
import { chatReducer, initialChatState } from './chatReducer';
import { Composer, type ComposerProps } from './Composer';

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
  document.body.className = '';
});

const COLORS = { light: '#BC4C00', dark: '#F0883E', highContrast: '#FFA657', highContrastLight: '#9A3B00' };

function renderHeader(over: Partial<ChatHeaderProps> = {}): void {
  const props: ChatHeaderProps = {
    title: 'Discount rounding',
    header: {
      project: { name: 'Shop Backend', emoji: '🛒', colors: COLORS },
      item: { key: 'SHOP-482', title: 'Checkout discount codes' },
      phase: 'Implementation',
    },
    status: 'idle',
    readOnly: false,
    ...over,
  };
  act(() => root.render(<ChatHeader {...props} />));
}

const MODELS = {
  options: [
    { id: 'gpt-4o', label: 'GPT-4o' },
    { id: 'sonnet', label: 'Claude Sonnet' },
    { id: 'o3', label: 'o3' },
  ],
  current: 'gpt-4o',
  canSetDefault: false,
};

function renderComposer(over: Partial<ComposerProps> = {}): ComposerProps {
  const props: ComposerProps = {
    input: <textarea aria-label="Message" />,
    models: MODELS,
    readOnly: false,
    busy: false,
    canSend: true,
    onSubmit: vi.fn((e) => e?.preventDefault()),
    onStop: vi.fn(),
    onPickModel: vi.fn(),
    ...over,
  };
  act(() => root.render(<Composer {...props} />));
  return props;
}

describe('ChatHeader', () => {
  it('shows only the project and the session title; the item is the tooltip', () => {
    renderHeader();
    const header = container.querySelector<HTMLElement>('[data-testid="chat-header"]')!;
    expect(container.querySelector('.chat-project')!.textContent).toBe('🛒Shop Backend');
    expect(container.querySelector('.chat-title')!.textContent).toBe('Discount rounding');
    expect(header.textContent).not.toContain('SHOP-482');
    expect(header.title).toBe('SHOP-482 Checkout discount codes · Implementation');
    expect(container.querySelector('select')).toBeNull();
    expect(container.querySelector<HTMLElement>('.chat-project-dot')!.style.background).toBe('#F0883E');
  });

  it('uses the light color in a light theme; an Inbox session says Inbox', () => {
    document.body.classList.add('vscode-light');
    renderHeader();
    expect(container.querySelector<HTMLElement>('.chat-project-dot')!.style.background).toBe('#BC4C00');
    renderHeader({ header: {}, title: undefined });
    expect(container.querySelector('.chat-project')!.textContent).toBe('Inbox');
    expect(container.querySelector('.chat-title')!.textContent).toBe('New session');
    expect(container.querySelector('.chat-project-dot')).toBeNull();
  });

  it('shows Error and Read-only', () => {
    renderHeader({ status: 'error', readOnly: true });
    expect(container.textContent).toContain('Error');
    expect(container.textContent).toContain('Read-only');
  });
});

describe('Composer: folder and branch', () => {
  it('shows the folder and, next to it, the branch; folder only outside git', () => {
    renderComposer({ workspace: { cwd: 'C:\\code\\shop', branch: 'feature/discounts' } });
    const line = container.querySelector<HTMLElement>('[data-testid="workspace-line"]')!;
    expect(line.textContent).toBe('C:\\code\\shopfeature/discounts');
    expect(container.querySelector<HTMLElement>('.composer-folder')!.title).toBe('C:\\code\\shop');
    renderComposer({ workspace: { cwd: '/r', branch: 'abc123', detached: true } });
    expect(container.querySelector<HTMLElement>('.composer-branch')!.title).toBe('Detached HEAD at abc123');
    renderComposer({ workspace: { cwd: '/r' } });
    expect(container.querySelector('[data-testid="workspace-branch"]')).toBeNull();
    renderComposer();
    expect(container.querySelector('[data-testid="workspace-line"]')).toBeNull();
  });

  it('the reducer stores it', () => {
    const s = chatReducer(initialChatState, { type: 'workspace', cwd: '/r', branch: 'main' });
    expect(s.workspace).toEqual({ cwd: '/r', branch: 'main' });
  });
});

describe('Composer: send and stop', () => {
  it('sends when allowed; Stop while busy; no toolbar when read-only', () => {
    const p = renderComposer({ canSend: false });
    const send = () => container.querySelector<HTMLButtonElement>('button[aria-label="Send"]');
    expect(send()!.disabled).toBe(true);
    renderComposer({ ...p, canSend: true });
    act(() => send()!.click());
    expect(p.onSubmit).toHaveBeenCalled();
    renderComposer({ ...p, busy: true });
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Stop"]')!.click());
    expect(p.onStop).toHaveBeenCalled();
    renderComposer({ ...p, readOnly: true });
    expect(container.querySelector('.composer-toolbar')).toBeNull();
  });
});

describe('Composer: model picker', () => {
  const select = () => container.querySelector<HTMLSelectElement>('select[aria-label="Model"]');

  it('picking a model calls back; none without models or when read-only', () => {
    const p = renderComposer();
    act(() => {
      select()!.value = 'sonnet';
      select()!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(p.onPickModel).toHaveBeenCalledWith('sonnet');
    renderComposer({ models: undefined });
    expect(select()).toBeNull();
    renderComposer({ readOnly: true });
    expect(select()).toBeNull();
  });

  it('favourites first in their own group, then all other models', () => {
    renderComposer({ models: { ...MODELS, favorites: ['o3', 'sonnet', 'gone'] } });
    const groups = [...container.querySelectorAll('select[aria-label="Model"] optgroup')];
    expect(groups.map((g) => g.getAttribute('label'))).toEqual(['Favourites', 'All models']);
    expect([...groups[0]!.querySelectorAll('option')].map((o) => o.value)).toEqual(['o3', 'sonnet']);
    expect([...groups[1]!.querySelectorAll('option')].map((o) => o.value)).toEqual(['gpt-4o']);
  });

  it('no favourites: one flat list, and no star', () => {
    renderComposer({ models: { ...MODELS, favorites: ['gpt-4o'] } });
    expect(container.querySelector('.chat-favorite')).toBeNull();
    renderComposer({ models: { ...MODELS, favorites: [] } });
    expect(container.querySelector('optgroup')).toBeNull();
  });

  it('the reducer stores models; a pick shows at once', () => {
    let s = chatReducer(initialChatState, { type: 'header', header: { phase: 'Review' } });
    expect(s.header).toEqual({ phase: 'Review' });
    expect(chatReducer(s, { type: 'modelPicked', model: 'x' })).toBe(s);
    s = chatReducer(s, { type: 'models', models: [{ id: 'a', label: 'A' }], current: 'a', canSetDefault: false });
    s = chatReducer(s, { type: 'modelPicked', model: 'b' });
    expect(s.models).toEqual({ options: [{ id: 'a', label: 'A' }], current: 'b', canSetDefault: false });
  });
});

describe('Composer: reasoning effort slider', () => {
  const slider = () => container.querySelector<HTMLInputElement>('input[aria-label="Reasoning effort"]');
  const value = () => container.querySelector('[data-testid="effort-value"]')?.textContent;

  it('shows the level name; moving it picks the level', () => {
    const onPickEffort = vi.fn();
    renderComposer({ effort: { effort: 'medium', available: true }, onPickEffort });
    expect(slider()!.value).toBe('2');
    expect(value()).toBe('medium');
    act(() => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      set.call(slider(), '5');
      slider()!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(onPickEffort).toHaveBeenCalledWith('max');
  });

  it('disabled with the reason as tooltip; the note as tooltip when the model lacks the level', () => {
    renderComposer({
      effort: { effort: 'default', available: false, reason: 'This provider has no reasoning effort setting.' },
    });
    expect(slider()!.disabled).toBe(true);
    const label = () => container.querySelector<HTMLElement>('.chat-effort')!;
    expect(label().title).toBe('This provider has no reasoning effort setting.');
    renderComposer({ effort: { effort: 'max', available: true, note: 'GPT-5 has no "max" effort; "high" is sent.' } });
    expect(label().title).toMatch(/"high" is sent/);
    expect(label().className).toContain('has-note');
    renderComposer({ effort: { effort: 'max', available: true }, readOnly: true });
    expect(slider()).toBeNull();
  });

  it('the reducer shows a pick at once and takes the host state', () => {
    let s = chatReducer(initialChatState, { type: 'effort', effort: 'low', available: true });
    s = chatReducer(s, { type: 'effortPicked', effort: 'high' });
    expect(s.effort).toEqual({ effort: 'high', available: true });
    expect(chatReducer(initialChatState, { type: 'effortPicked', effort: 'high' }).effort).toBeUndefined();
  });
});
