import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { SidebarModel, SidebarSession, SidebarWebviewToHost } from '../../../src/shared/protocol/sidebar';
import { relTime } from './relTime';
import { SidebarApp } from './SidebarApp';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = Date.parse('2026-11-28T12:00:00.000Z');

const model: SidebarModel = {
  notices: [],
  filterEmpty: false,
  live: [],
  projects: [
    {
      slug: 'orca',
      name: 'ORCA',
      colors: { light: '#0969DA', dark: '#58A6FF', highContrast: '#79C0FF', highContrastLight: '#0550AE' },
      liveCount: 0,
      needsInput: 0,
      sessionCount: 1,
      tooltip: '/v/projects/orca',
      context: 'project',
      items: [
        {
          id: 'orca/a',
          label: 'ORCA-1 Login',
          phase: 'Implementing',
          phaseUnknown: false,
          time: NOW - 5 * 60_000,
          tooltip: '',
          context: 'item',
          sessions: [
            {
              file: '/v/s/one.md',
              sessionId: 'one',
              title: 'First chat',
              state: 'idle',
              external: false,
              time: NOW - 5 * 60_000,
              tooltip: 'First chat',
              context: 'session',
            },
          ],
        },
      ],
    },
  ],
  unfiled: [],
  hasArchive: false,
};

let host: HTMLDivElement | undefined;
afterEach(() => host?.remove());

function render(m: SidebarModel = model, state?: unknown): SidebarWebviewToHost[] {
  const posted: SidebarWebviewToHost[] = [];
  host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const viewState = { getState: () => state, setState: () => undefined };
  act(() =>
    root.render(<SidebarApp post={(x) => posted.push(x)} viewState={viewState} initialModel={m} initialNow={NOW} />),
  );
  return posted;
}

const s = (file: string, title: string, extra: Partial<SidebarSession> = {}): SidebarSession => ({
  file,
  sessionId: file,
  title,
  state: 'idle',
  external: false,
  time: NOW,
  tooltip: title,
  context: 'session',
  ...extra,
});

describe('SidebarApp', () => {
  it('draws the project banner, the item with its phase and the session without the billing route', () => {
    render();
    expect(host!.querySelector('.banner-name')?.textContent).toBe('ORCA');
    expect(host!.querySelector('.pill')?.textContent).toBe('Implementing');
    const session = host!.querySelector('.row.session');
    expect(session?.textContent).toContain('First chat');
    expect(session?.textContent).toContain('5m');
    expect(session?.textContent).not.toContain('Anthropic');
    expect(host!.textContent).not.toContain('Inbox');
  });

  it('opens a session on click', () => {
    const posted = render();
    act(() => host!.querySelector<HTMLElement>('.row.session')!.click());
    expect(posted).toContainEqual({
      type: 'run',
      command: 'agentdesk.openSession',
      target: { kind: 'session', id: '/v/s/one.md' },
    });
  });
});

describe('SidebarApp done fold and archive', () => {
  it('folds done sessions into a collapsed "Done (n)" row and shows codicons', () => {
    const item = model.projects[0]!.items[0]!;
    const m: SidebarModel = {
      ...model,
      projects: [
        {
          ...model.projects[0]!,
          icon: 'rocket',
          items: [{ ...item, icon: 'tools', sessions: [s('/a', 'Active'), s('/d', 'Finished', { state: 'done' })] }],
        },
      ],
    };
    const posted = render(m);
    expect(host!.querySelector('.banner-glyph .codicon-rocket')).not.toBeNull();
    expect(host!.querySelector('.item-icon .codicon-tools')).not.toBeNull();
    expect(host!.textContent).not.toContain('Finished');
    const done = host!.querySelector<HTMLElement>('.row-done')!;
    expect(done.textContent).toBe('Done (1)');
    act(() => done.click());
    expect(host!.textContent).toContain('Finished');
    act(() => host!.querySelector<HTMLButtonElement>('.row.session button[title="Archive"]')!.click());
    expect(posted).toContainEqual({ type: 'run', command: 'agentdesk.archive', target: { kind: 'session', id: '/a' } });
  });

  it('searches the archive by title and item key, with the project and item as context', () => {
    const m: SidebarModel = {
      ...model,
      hasArchive: true,
      archive: [
        {
          key: 'orca',
          label: 'ORCA',
          slug: 'orca',
          restorable: false,
          items: [
            {
              id: 'orca/old',
              label: 'ORCA-7 Payments',
              tooltip: '',
              sessions: [s('/x', 'Stripe hooks', { context: 'archive.session' })],
            },
          ],
          sessions: [s('/y', 'Login spike', { context: 'archive.session', itemLabel: 'ORCA-1 Login' })],
        },
      ],
    };
    const posted = render(m, { archiveOpen: true });
    const input = host!.querySelector<HTMLInputElement>('.archive-search input')!;
    const type = (v: string): void =>
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setter.call(input, v);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    type('orca-7');
    const archive = host!.querySelector('.archive')!;
    expect(archive.textContent).toContain('ORCA-7 Payments');
    expect(archive.textContent).toContain('Stripe hooks');
    expect(archive.textContent).toContain('ORCA › ORCA-7 Payments');
    expect(archive.textContent).not.toContain('Login spike');
    type('LOGIN');
    expect(archive.textContent).toContain('Login spike');
    act(() => archive.querySelector<HTMLButtonElement>('.row.session button[title="Restore"]')!.click());
    expect(posted).toContainEqual({
      type: 'run',
      command: 'agentdesk.restore',
      target: { kind: 'archivedSession', id: '/y' },
    });
  });
});

describe('relTime', () => {
  it('is compact', () => {
    expect(relTime(NOW - 30_000, NOW)).toBe('now');
    expect(relTime(NOW - 2 * 3_600_000, NOW)).toBe('2h');
    expect(relTime(NOW - 3 * 86_400_000, NOW)).toBe('3d');
  });
});
