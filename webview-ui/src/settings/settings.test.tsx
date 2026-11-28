import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  moveFavorite,
  parseSettingsHostMessage,
  parseSettingsWebviewMessage,
  type SettingsHostToWebview,
  type SettingsView,
  type SettingsWebviewToHost,
  toggleFavorite,
} from '../../../src/shared/protocol/settings';
import { modelRows, SettingsApp } from './SettingsApp';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const view: SettingsView = {
  defaultProvider: 'copilot',
  defaultModels: { 'claude-code': 'opus' },
  favorites: ['claude-code:opus', 'copilot:gpt-x', 'claude-code:sonnet'],
  effort: 'high',
  mode: 'default',
  vaultPath: '',
  vaultPathEffective: 'C:\\AgentDeskVault',
  worktreeRoot: 'D:\\wt',
  worktreeRootEffective: 'D:\\wt',
  notifications: true,
  autoArchiveDays: 14,
  allowRepoLocalContext: false,
  phases: [{ name: 'New' }, { name: 'Done' }],
  overridden: [],
};

let container: HTMLDivElement;
let root: Root;
let posted: SettingsWebviewToHost[];

function send(msg: SettingsHostToWebview): void {
  expect(parseSettingsHostMessage(msg).ok).toBe(true);
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { data: msg }));
  });
}

const q = <T extends Element>(sel: string): T => {
  const el = container.querySelector<T>(sel);
  if (!el) throw new Error(`no ${sel}`);
  return el;
};
const byLabel = (label: string): HTMLInputElement | HTMLButtonElement => q(`[aria-label="${label}"]`);
const buttonByText = (text: string): HTMLButtonElement => {
  const b = [...container.querySelectorAll('button')].find((x) => x.textContent?.trim() === text);
  if (!b) throw new Error(`no button ${text}`);
  return b;
};

beforeEach(() => {
  posted = [];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(<SettingsApp post={(m) => posted.push(m)} />));
  send({ type: 'settings', settings: view });
  send({
    type: 'models',
    provider: 'claude-code',
    models: [
      { id: 'default', label: 'Default (Sonnet 5)' },
      { id: 'sonnet', label: 'Sonnet 5' },
      { id: 'opus', label: 'Opus 5' },
    ],
  });
  send({ type: 'models', provider: 'copilot', models: [{ id: 'auto', label: 'Auto' }] });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('SettingsApp', () => {
  it('says ready and renders every section', () => {
    expect(posted[0]).toEqual({ type: 'ready' });
    const headings = [...container.querySelectorAll('h2')].map((h) => h.textContent);
    expect(headings).toEqual(['Providers', 'Models', 'Reasoning effort', 'Mode', 'General']);
  });

  it('every posted message passes the host guard', () => {
    act(() => (byLabel('Re-check Copilot') as HTMLButtonElement).click());
    expect(posted.every((m) => parseSettingsWebviewMessage(m).ok)).toBe(true);
  });

  it('shows provider status and billing, and re-checks', () => {
    send({
      type: 'providerStatus',
      status: {
        provider: 'claude-code',
        state: 'unavailable',
        summary: 'Not available',
        detail: 'not signed in',
        billing: 'Billed: Anthropic',
      },
    });
    const status = q('[aria-label="Claude Code status"]');
    expect(status.textContent).toContain('not signed in');
    expect(status.textContent).toContain('Billed: Anthropic');
    act(() => (byLabel('Re-check Claude Code') as HTMLButtonElement).click());
    expect(posted.at(-1)).toEqual({ type: 'recheck', provider: 'claude-code' });
  });

  it('switches the default provider', () => {
    const radio = q<HTMLInputElement>('input[name="default-provider"][value="claude-code"]');
    act(() => radio.click());
    expect(posted.at(-1)).toEqual({ type: 'setDefaultProvider', provider: 'claude-code' });
  });

  it('toggles a favourite, sets and clears the default model', () => {
    act(() => (byLabel('Favourite: Sonnet 5') as HTMLButtonElement).click());
    expect(posted.at(-1)).toEqual({ type: 'setFavorites', favorites: ['claude-code:opus', 'copilot:gpt-x'] });
    act(() => (byLabel('Default Claude Code model: Sonnet 5') as HTMLInputElement).click());
    expect(posted.at(-1)).toEqual({ type: 'setDefaultModel', provider: 'claude-code', model: 'sonnet' });
    act(() => (byLabel('Claude Code: no default model (the provider decides)') as HTMLInputElement).click());
    expect(posted.at(-1)).toEqual({ type: 'setDefaultModel', provider: 'claude-code' });
  });

  it('reorders favourites within a provider', () => {
    act(() => (byLabel('Move Sonnet 5 up') as HTMLButtonElement).click());
    expect(posted.at(-1)).toEqual({
      type: 'setFavorites',
      favorites: ['claude-code:sonnet', 'copilot:gpt-x', 'claude-code:opus'],
    });
    expect((byLabel('Move Opus 5 up') as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows unlisted favourites and adds a model id by hand', () => {
    const copilot = q('[aria-label="Copilot models"]');
    expect(copilot.textContent).toContain('gpt-x');
    expect(copilot.textContent).toContain('not listed');
    const input = q<HTMLInputElement>('#add-model-copilot');
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, 'o9');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const add = [...container.querySelectorAll('button')].filter((b) => b.textContent === 'Add as favourite');
    act(() => add[0]!.click());
    expect(posted.at(-1)).toEqual({
      type: 'setFavorites',
      favorites: ['claude-code:opus', 'copilot:gpt-x', 'claude-code:sonnet', 'copilot:o9'],
    });
  });

  it('effort slider posts the chosen level', () => {
    const slider = q<HTMLInputElement>('#effort');
    expect(slider.value).toBe('3');
    expect(slider.getAttribute('aria-valuetext')).toBe('High');
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(slider, '5');
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(posted.at(-1)).toEqual({ type: 'setEffort', effort: 'max' });
  });

  it('default mode select posts the chosen mode', () => {
    const select = q<HTMLSelectElement>('#defaultMode');
    expect(select.value).toBe('default');
    act(() => {
      select.value = 'plan';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(posted.at(-1)).toEqual({ type: 'setDefaultMode', mode: 'plan' });
  });

  it('general: browse, toggles, auto-archive days, phases link', () => {
    const browse = [...container.querySelectorAll('button')].filter((b) => b.textContent === 'Browse…');
    act(() => browse[0]!.click());
    expect(posted.at(-1)).toEqual({ type: 'browse', key: 'vaultPath' });
    const days = q<HTMLInputElement>('#autoArchiveDays');
    act(() => {
      days.focus();
      days.value = '30';
      days.blur();
    });
    expect(posted.at(-1)).toEqual({ type: 'setAutoArchiveDays', days: 30 });
    const vault = q<HTMLInputElement>('#vaultPath');
    act(() => {
      vault.focus();
      vault.value = 'E:\\Vault';
      vault.blur();
    });
    expect(posted.at(-1)).toEqual({ type: 'setPath', key: 'vaultPath', value: 'E:\\Vault' });
    expect(container.textContent).toContain('outside every git repository');
    expect([...container.querySelectorAll('.phases li')].map((l) => l.textContent)).toEqual(['New', 'Done']);
    act(() => buttonByText('Edit in settings.json (agentdesk.phases)').click());
    expect(posted.at(-1)).toEqual({ type: 'openSettingsJson' });
  });

  it('updates live from a new settings push and shows overrides', () => {
    send({ type: 'settings', settings: { ...view, effort: 'low', overridden: ['phases'] } });
    expect(q<HTMLInputElement>('#effort').value).toBe('1');
    expect(container.textContent).toContain('Workspace settings override agentdesk.phases');
  });
});

describe('favourites helpers', () => {
  const favs = ['claude-code:opus', 'copilot:a', 'claude-code:sonnet', 'claude-code:haiku'];
  it('toggles', () => {
    expect(toggleFavorite(favs, 'copilot', 'a')).toEqual([
      'claude-code:opus',
      'claude-code:sonnet',
      'claude-code:haiku',
    ]);
    expect(toggleFavorite(favs, 'copilot', 'b')).toEqual([...favs, 'copilot:b']);
  });
  it('moves within the provider only, keeping other slots', () => {
    expect(moveFavorite(favs, 'claude-code', 'sonnet', -1)).toEqual([
      'claude-code:sonnet',
      'copilot:a',
      'claude-code:opus',
      'claude-code:haiku',
    ]);
    expect(moveFavorite(favs, 'claude-code', 'haiku', 1)).toEqual(favs);
  });
  it('model rows: favourites first, then listed, then an unlisted default', () => {
    const rows = modelRows(
      'claude-code',
      [
        { id: 'a', label: 'A' },
        { id: 'opus', label: 'Opus' },
      ],
      favs,
      'zz',
    );
    expect(rows.map((r) => [r.id, r.favorite, r.unlisted])).toEqual([
      ['opus', true, false],
      ['sonnet', true, true],
      ['haiku', true, true],
      ['a', false, false],
      ['zz', false, true],
    ]);
  });
});

describe('webview-ui/src/settings/settings.css', () => {
  it('takes every color from --vscode-* variables', () => {
    const css = readFileSync(join(process.cwd(), 'webview-ui/src/settings/settings.css'), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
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
