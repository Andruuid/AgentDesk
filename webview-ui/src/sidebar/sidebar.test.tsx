import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { SidebarModel, SidebarWebviewToHost } from '../../../src/shared/protocol/sidebar';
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

function render(): SidebarWebviewToHost[] {
  const posted: SidebarWebviewToHost[] = [];
  host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(<SidebarApp post={(m) => posted.push(m)} initialModel={model} initialNow={NOW} />));
  return posted;
}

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

describe('relTime', () => {
  it('is compact', () => {
    expect(relTime(NOW - 30_000, NOW)).toBe('now');
    expect(relTime(NOW - 2 * 3_600_000, NOW)).toBe('2h');
    expect(relTime(NOW - 3 * 86_400_000, NOW)).toBe('3d');
  });
});
