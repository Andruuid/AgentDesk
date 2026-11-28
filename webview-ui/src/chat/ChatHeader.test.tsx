import { act } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatHeader, type ChatHeaderProps } from './ChatHeader';
import { chatReducer, initialChatState } from './chatReducer';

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

function render(over: Partial<ChatHeaderProps> = {}): ChatHeaderProps {
  const props: ChatHeaderProps = {
    title: 'Discount rounding',
    providerLabel: 'Copilot (VS Code LM)',
    header: {
      project: { name: 'Shop Backend', emoji: '🛒', colors: COLORS },
      item: { key: 'SHOP-482', title: 'Checkout discount codes' },
      phase: 'Implementation',
    },
    models: {
      options: [
        { id: 'gpt-4o', label: 'GPT-4o' },
        { id: 'sonnet', label: 'Claude Sonnet' },
      ],
      current: 'gpt-4o',
      projectDefault: 'gpt-4o',
      canSetDefault: true,
    },
    status: 'idle',
    readOnly: false,
    onPickModel: vi.fn(),
    onMakeDefault: vi.fn(),
    ...over,
  };
  act(() => root.render(<ChatHeader {...props} />));
  return props;
}

describe('ChatHeader (S-20 AC4)', () => {
  it('shows project icon and color, item, phase, provider and model', () => {
    render();
    const header = container.querySelector<HTMLElement>('[data-testid="chat-header"]')!;
    expect(header.textContent).toContain('🛒 Shop Backend');
    expect(header.textContent).toContain('SHOP-482 Checkout discount codes');
    expect(header.textContent).toContain('Implementation');
    expect(header.textContent).toContain('Copilot (VS Code LM)');
    expect(header.style.borderLeftColor).toBeTruthy();
    const select = container.querySelector('select')!;
    expect(select.value).toBe('gpt-4o');
    expect([...select.options].map((o) => o.textContent)).toEqual(['GPT-4o (project default)', 'Claude Sonnet']);
    expect(container.querySelector('.chat-make-default')).toBeNull();
  });

  it('uses the light color in a light theme', () => {
    document.body.className = 'vscode-light';
    render();
    const header = container.querySelector<HTMLElement>('[data-testid="chat-header"]')!;
    expect(header.getAttribute('style')?.toLowerCase()).toMatch(/bc4c00|188, 76, 0/);
  });

  it('picking a model calls back; a non-default model offers "Make project default"', () => {
    const props = render({
      models: {
        options: [
          { id: 'gpt-4o', label: 'GPT-4o' },
          { id: 'sonnet', label: 'Claude Sonnet' },
        ],
        current: 'sonnet',
        projectDefault: 'gpt-4o',
        canSetDefault: true,
      },
    });
    const select = container.querySelector('select')!;
    act(() => {
      select.value = 'gpt-4o';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(props.onPickModel).toHaveBeenCalledWith('gpt-4o');
    act(() => container.querySelector<HTMLButtonElement>('.chat-make-default')!.click());
    expect(props.onMakeDefault).toHaveBeenCalledWith('sonnet');
  });

  it('an Inbox session without models shows no context row and no picker', () => {
    render({ header: {}, models: { options: [], canSetDefault: false } });
    expect(container.querySelector('.chat-context')).toBeNull();
    expect(container.querySelector('select')).toBeNull();
  });
});

describe('Wrap Up button (S-26)', () => {
  const wrapButton = () => container.querySelector<HTMLButtonElement>('.chat-wrap-up');

  it('shows when the provider can summarize, disables while running, never when read-only', () => {
    const onWrapUp = vi.fn();
    render({ wrapUp: { available: true, running: false }, onWrapUp });
    act(() => wrapButton()!.click());
    expect(onWrapUp).toHaveBeenCalledTimes(1);
    render({ wrapUp: { available: true, running: true }, onWrapUp });
    expect(wrapButton()!.disabled).toBe(true);
    expect(wrapButton()!.textContent).toBe('Wrapping up…');
    render({ wrapUp: { available: false, running: false } });
    expect(wrapButton()).toBeNull();
    render({ wrapUp: { available: true, running: false }, readOnly: true });
    expect(wrapButton()).toBeNull();
  });

  it('the reducer stores the host state', () => {
    const s = chatReducer(initialChatState, { type: 'wrapUp', available: true, running: true });
    expect(s.wrapUp).toEqual({ available: true, running: true });
  });
});

describe('chatReducer header and models (S-20)', () => {
  it('stores header and models; a pick shows at once', () => {
    let s = chatReducer(initialChatState, { type: 'header', header: { phase: 'Review' } });
    expect(s.header).toEqual({ phase: 'Review' });
    expect(chatReducer(s, { type: 'modelPicked', model: 'x' })).toBe(s);
    s = chatReducer(s, { type: 'models', models: [{ id: 'a', label: 'A' }], current: 'a', canSetDefault: false });
    s = chatReducer(s, { type: 'modelPicked', model: 'b' });
    expect(s.models).toEqual({ options: [{ id: 'a', label: 'A' }], current: 'b', canSetDefault: false });
  });
});

describe('billing badge (S-37 AC4)', () => {
  const badge = () => container.querySelector<HTMLElement>('[data-testid="billing-badge"]');

  it('shows the route, "(inferred)" for older sessions, and nothing without one', () => {
    render({ billing: { route: 'anthropic', inferred: false } });
    expect(badge()?.textContent).toBe('Billed: Anthropic');
    expect(badge()?.className).toContain('chat-billing-anthropic');
    render({ billing: { route: 'copilot', inferred: true } });
    expect(badge()?.textContent).toBe('Billed: Copilot plan (inferred)');
    expect(badge()?.title).toMatch(/inferred from its provider/);
    render({ billing: undefined });
    expect(badge()).toBeNull();
  });

  it('the reducer keeps it from init', () => {
    const s = chatReducer(initialChatState, {
      type: 'init',
      sessionId: 's',
      providerLabel: 'Claude Code (Anthropic)',
      billing: { route: 'anthropic', inferred: false },
    });
    expect(s.billing).toEqual({ route: 'anthropic', inferred: false });
  });
});
