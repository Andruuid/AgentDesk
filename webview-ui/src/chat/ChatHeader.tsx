// Chat header: the project (a dot in its palette color, S-20) and the
// session's title, nothing else. Model, effort, the folder and the branch
// sit with the message box (Composer.tsx); provider and billing are
// settings, not shown here. Wrap Up and Mark Done are in the panel's title
// bar. The work item is the header's tooltip. The context-window meter
// (ContextMeter.tsx) sits on the right once the provider reported figures.

import { useEffect, useState } from 'react';
import type { ChatHeaderInfo } from '../../../src/shared/protocol/chat';
import type { ContextState } from './chatReducer';
import { ContextMeter } from './ContextMeter';

type ThemeKind = 'light' | 'dark' | 'highContrast' | 'highContrastLight';

/** VS Code's theme kind from the body classes it sets on webviews. */
export function themeKind(body: HTMLElement = document.body): ThemeKind {
  const c = body.classList;
  if (c.contains('vscode-high-contrast-light')) return 'highContrastLight';
  if (c.contains('vscode-high-contrast')) return 'highContrast';
  if (c.contains('vscode-light')) return 'light';
  return 'dark';
}

function useThemeKind(): ThemeKind {
  const [kind, setKind] = useState<ThemeKind>(() => themeKind());
  useEffect(() => {
    const observer = new MutationObserver(() => setKind(themeKind()));
    observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);
  return kind;
}

export interface ChatHeaderProps {
  title?: string;
  header: ChatHeaderInfo;
  status: 'idle' | 'running' | 'error';
  readOnly: boolean;
  /** Context-window figures; undefined = no meter. */
  context?: ContextState;
}

/** "SHOP-482 Checkout discount codes · Implementation", for the tooltip. */
export function itemTooltip(header: ChatHeaderInfo): string | undefined {
  const item = header.item && [header.item.key, header.item.title].filter(Boolean).join(' ');
  return [item, header.phase].filter(Boolean).join(' · ') || undefined;
}

export function ChatHeader(p: ChatHeaderProps) {
  const theme = useThemeKind();
  const { project } = p.header;
  const color = project?.colors?.[theme];

  return (
    <header className="chat-header" data-testid="chat-header" title={itemTooltip(p.header)}>
      <div className="chat-header-text">
        <div className="chat-project">
          {color && <span className="chat-project-dot" style={{ background: color }} aria-hidden="true" />}
          {project?.emoji && <span className="chat-project-icon">{project.emoji}</span>}
          <span className="chat-project-name">{project?.name ?? 'Inbox'}</span>
        </div>
        <div className="chat-title">{p.title ?? 'New session'}</div>
      </div>
      {p.status === 'error' && <span className="chat-status chat-status-error">Error</span>}
      {p.readOnly && <span className="chat-status">Read-only</span>}
      {p.context && <ContextMeter context={p.context} />}
    </header>
  );
}
