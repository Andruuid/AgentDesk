// The AgentDesk sidebar (webview view, replaces the native tree).
//
// Layout, top to bottom: notices and the S-34 filter, a compact "Live" strip
// (sessions running or waiting, any window; hidden when none), one banner per
// project (tinted with its palette color) with its work items and their
// sessions (newest activity first, from the host), a quiet "Unfiled" group
// (sessions without a work item; absent when empty), and, after a big gap
// at the bottom, the Archive (collapsed; the host fills it only while open).
//
// Keyboard: roving tabindex over the rows; Up/Down move, Right/Left
// expand/collapse (or go to child/parent), Enter/Space activate, Home/End,
// Shift+F10 or the context-menu key open the row's menu (also right-click
// and the "…" button on hover). Expansion state is kept in the webview state.

import {
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  OPEN_EXTERNAL_SESSION,
  OPEN_SESSION,
  parseSidebarHostMessage,
  SIDEBAR_MENUS,
  type SidebarArchiveGroup,
  type SidebarColors,
  type SidebarContext,
  type SidebarItem,
  type SidebarModel,
  type SidebarProject,
  type SidebarSession,
  type SidebarTarget,
  type SidebarWebviewToHost,
} from '../../../src/shared/protocol/sidebar';
import { CardMenu, type CardMenuEntry } from '../board/CardMenu';
import {
  ArchiveBox,
  Attention,
  Chat,
  Check,
  Chevron,
  ErrorMark,
  External,
  More,
  Plus,
  Pulse,
  Spinner,
  Tray,
} from './icons';
import { relTime } from './relTime';

type ThemeKind = keyof SidebarColors;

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

export interface ViewState {
  getState(): unknown;
  setState(state: unknown): void;
}

interface Persisted {
  open?: Record<string, boolean>;
  archiveOpen?: boolean;
}

export interface SidebarAppProps {
  post(message: SidebarWebviewToHost): void;
  viewState?: ViewState;
  /** Tests and the preview: start with this model instead of waiting for the host. */
  initialModel?: SidebarModel;
  initialNow?: number;
}

const SESSIONS_SHOWN = 6;
const DEFAULT_OPEN_ITEMS = 2;

export function SidebarApp({ post, viewState, initialModel, initialNow }: SidebarAppProps) {
  const theme = useThemeKind();
  const [model, setModel] = useState<SidebarModel | undefined>(initialModel);
  const [now, setNow] = useState(initialNow ?? Date.now());
  const [persisted] = useState<Persisted>(() => (viewState?.getState() as Persisted | undefined) ?? {});
  const [open, setOpen] = useState<Record<string, boolean>>(persisted.open ?? {});
  const [archiveOpen, setArchiveOpen] = useState(!!persisted.archiveOpen);
  const [more, setMore] = useState<Record<string, boolean>>({});
  const [activeKey, setActiveKey] = useState<string | undefined>();
  const [menu, setMenu] = useState<{ x: number; y: number; entries: CardMenuEntry[] } | undefined>();
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onMessage = (e: MessageEvent): void => {
      const parsed = parseSidebarHostMessage(e.data);
      if (!parsed.ok) return;
      setModel(parsed.message.model);
      setNow(parsed.message.now);
    };
    window.addEventListener('message', onMessage);
    post({ type: 'ready' });
    if (archiveOpen) post({ type: 'archiveOpen', open: true });
    const timer = setInterval(() => setNow((n) => n + 60_000), 60_000);
    return () => {
      window.removeEventListener('message', onMessage);
      clearInterval(timer);
    };
    // Mount only.
  }, []);

  useEffect(() => {
    viewState?.setState({ open, archiveOpen } satisfies Persisted);
  }, [open, archiveOpen, viewState]);

  // Roving tabindex: exactly one row is tabbable.
  useEffect(() => {
    const root = rootRef.current;
    if (!root || root.querySelector('[data-row][tabindex="0"]')) return;
    root.querySelector<HTMLElement>('[data-row]')?.setAttribute('tabindex', '0');
  });

  const toggle = useCallback((key: string, current: boolean) => setOpen((o) => ({ ...o, [key]: !current })), []);

  const run = useCallback((command: string, target: SidebarTarget) => post({ type: 'run', command, target }), [post]);

  const openMenu = useCallback(
    (e: { clientX: number; clientY: number }, context: SidebarContext, target: SidebarTarget) => {
      const list = SIDEBAR_MENUS[context];
      if (!list.length) return;
      const entries: CardMenuEntry[] = list.map((m, i) => ({
        label: m.title,
        separator: i > 0 && list[i - 1]!.group !== m.group,
        run: () => run(m.command, target),
      }));
      setMenu({ x: e.clientX, y: e.clientY, entries });
    },
    [run],
  );

  const toggleArchive = (): void => {
    const next = !archiveOpen;
    setArchiveOpen(next);
    post({ type: 'archiveOpen', open: next });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (menu) return;
    const root = rootRef.current;
    const row = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('[data-row]');
    if (!root || !row) return;
    const rows = [...root.querySelectorAll<HTMLElement>('[data-row]')];
    const i = rows.indexOf(row);
    const focus = (el: HTMLElement | undefined | null): void => {
      if (!el) return;
      e.preventDefault();
      el.focus();
    };
    const expanded = row.getAttribute('aria-expanded');
    switch (e.key) {
      case 'ArrowDown':
        return focus(rows[i + 1]);
      case 'ArrowUp':
        return focus(rows[i - 1]);
      case 'Home':
        return focus(rows[0]);
      case 'End':
        return focus(rows[rows.length - 1]);
      case 'ArrowRight':
        if (expanded === 'false') {
          e.preventDefault();
          row.click();
        } else if (expanded === 'true') focus(rows[i + 1]);
        return;
      case 'ArrowLeft': {
        if (expanded === 'true') {
          e.preventDefault();
          row.click();
          return;
        }
        const parent = row.dataset.parent;
        return focus(parent ? root.querySelector<HTMLElement>(`[data-key="${CSS.escape(parent)}"]`) : undefined);
      }
      case 'Enter':
      case ' ':
        e.preventDefault();
        row.click();
        return;
      case 'ContextMenu':
      case 'F10':
        if (e.key === 'F10' && !e.shiftKey) return;
        e.preventDefault();
        row.dispatchEvent(
          new globalThis.MouseEvent('contextmenu', {
            bubbles: true,
            clientX: row.getBoundingClientRect().left + 24,
            clientY: row.getBoundingClientRect().bottom,
          }),
        );
        return;
    }
  };

  const rowProps = (key: string, level: number, parent?: string) => ({
    'data-row': '',
    'data-key': key,
    ...(parent ? { 'data-parent': parent } : {}),
    role: 'treeitem',
    'aria-level': level,
    tabIndex: activeKey === key ? 0 : -1,
    onFocus: () => setActiveKey(key),
  });

  if (!model) return <div className="sidebar sidebar-loading" />;

  const colorOf = (c: SidebarColors | undefined): string | undefined => c?.[theme];
  const empty = !model.projects.length && !model.unfiled.length && !model.filter;

  // ---- rows

  const sessionRow = (s: SidebarSession, level: number, parent: string, kind: 'session' | 'archivedSession') => {
    const key = `s:${s.file}`;
    const target: SidebarTarget = { kind, id: s.file };
    const command = s.external && kind === 'session' ? OPEN_EXTERNAL_SESSION : OPEN_SESSION;
    return (
      <div
        key={key}
        {...rowProps(key, level, parent)}
        className={`row session state-${s.state}`}
        title={s.tooltip}
        onClick={() => run(command, target)}
        onContextMenu={(e) => {
          e.preventDefault();
          openMenu(e, s.context, target);
        }}
      >
        <span className="row-icon">
          <SessionIcon s={s} />
        </span>
        <span className="row-label">{s.title}</span>
        {s.itemLabel && <span className="row-note">{s.itemLabel}</span>}
        {s.state === 'needs-input' && <span className="tag tag-attention">needs input</span>}
        {s.owner && <span className="row-note">in {s.owner}</span>}
        <span className="row-time">{relTime(s.time, now)}</span>
        <RowMore onOpen={(e) => openMenu(e, s.context, target)} />
      </div>
    );
  };

  const sessionList = (
    sessions: readonly SidebarSession[],
    level: number,
    parent: string,
    kind: 'session' | 'archivedSession',
  ) => {
    const all = !!more[parent];
    const shown = all ? sessions : sessions.slice(0, SESSIONS_SHOWN);
    const hidden = sessions.length - shown.length;
    return (
      <>
        {shown.map((s) => sessionRow(s, level, parent, kind))}
        {(hidden > 0 || (all && sessions.length > SESSIONS_SHOWN)) && (
          <div
            {...rowProps(`more:${parent}`, level, parent)}
            className="row row-more"
            onClick={() => setMore((m) => ({ ...m, [parent]: !all }))}
          >
            <span className="row-icon" />
            <span className="row-label">{hidden > 0 ? `Show ${hidden} more` : 'Show fewer'}</span>
          </div>
        )}
      </>
    );
  };

  const itemRow = (item: SidebarItem, index: number, project: string) => {
    const key = `i:${item.id}`;
    const isOpen = open[key] ?? (index < DEFAULT_OPEN_ITEMS || !!item.live);
    const target: SidebarTarget = { kind: 'item', id: item.id };
    const has = item.sessions.length > 0;
    return (
      <div key={key} className="item-group" role="group">
        <div
          {...rowProps(key, 2, project)}
          {...(has ? { 'aria-expanded': isOpen } : {})}
          className={`row item${item.context === 'item.invalid' ? ' invalid' : ''}`}
          title={item.tooltip}
          onClick={() => has && toggle(key, isOpen)}
          onDoubleClick={() => run('agentdesk.openItem', target)}
          onContextMenu={(e) => {
            e.preventDefault();
            openMenu(e, item.context, target);
          }}
        >
          <span className="row-icon">{has ? <Chevron open={isOpen} /> : null}</span>
          {item.live && (
            <span
              className={`live-dot live-${item.live}`}
              title={item.live === 'needs-input' ? 'Needs input' : 'Running'}
            />
          )}
          <span className="row-label">{item.label}</span>
          {item.phase && <span className={`pill${item.phaseUnknown ? ' pill-unknown' : ''}`}>{item.phase}</span>}
          {item.context === 'item' && (
            <span className="row-actions">
              <button
                type="button"
                tabIndex={-1}
                className="icon-btn"
                title="New Session"
                aria-label="New Session"
                onClick={(e) => {
                  e.stopPropagation();
                  run('agentdesk.newSession', target);
                }}
              >
                <Plus />
              </button>
            </span>
          )}
          <RowMore onOpen={(e) => openMenu(e, item.context, target)} />
        </div>
        {has && isOpen && <div role="group">{sessionList(item.sessions, 3, key, 'session')}</div>}
      </div>
    );
  };

  const projectBlock = (p: SidebarProject) => {
    const key = `p:${p.slug}`;
    const isOpen = open[key] ?? true;
    const color = colorOf(p.colors);
    const target: SidebarTarget = { kind: 'project', id: p.slug };
    const style = (color ? { '--accent': color } : {}) as CSSProperties;
    return (
      <section key={key} className={`project${color ? '' : ' project-neutral'}`} style={style}>
        <div
          {...rowProps(key, 1)}
          aria-expanded={isOpen}
          className={`banner${p.context === 'project.invalid' ? ' invalid' : ''}`}
          title={p.tooltip}
          onClick={() => toggle(key, isOpen)}
          onContextMenu={(e) => {
            e.preventDefault();
            openMenu(e, p.context, target);
          }}
        >
          <span className={`banner-glyph${p.emoji ? ' banner-glyph-emoji' : ''}`} aria-hidden="true">
            {p.emoji ?? (p.name.trim()[0] ?? '?').toUpperCase()}
          </span>
          <span className="banner-name">{p.name}</span>
          <span className="banner-meta">
            {p.needsInput > 0 && (
              <span className="banner-live attention" title={`${p.needsInput} waiting for input`}>
                <Attention />
                {p.needsInput}
              </span>
            )}
            {p.liveCount - p.needsInput > 0 && (
              <span className="banner-live" title={`${p.liveCount - p.needsInput} running`}>
                <Spinner />
                {p.liveCount - p.needsInput}
              </span>
            )}
            <span className="banner-count" title={`${p.sessionCount} sessions`}>
              {p.sessionCount}
            </span>
          </span>
          {p.context === 'project' && (
            <span className="row-actions">
              <button
                type="button"
                tabIndex={-1}
                className="icon-btn"
                title="New Work Item"
                aria-label="New Work Item"
                onClick={(e) => {
                  e.stopPropagation();
                  run('agentdesk.newItem', target);
                }}
              >
                <Plus />
              </button>
            </span>
          )}
          <RowMore onOpen={(e) => openMenu(e, p.context, target)} />
          <span className="banner-chevron">
            <Chevron open={isOpen} />
          </span>
        </div>
        {isOpen && (
          <div className="project-body" role="group">
            {p.items.length ? (
              p.items.map((item, i) => itemRow(item, i, key))
            ) : (
              <div className="row row-empty">
                <span className="row-icon" />
                <span className="row-label">No work items yet.</span>
                {p.context === 'project' && (
                  <button type="button" className="link" onClick={() => run('agentdesk.newItem', target)}>
                    New Work Item
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </section>
    );
  };

  const unfiledKey = 'u:unfiled';
  const unfiledOpen = open[unfiledKey] ?? true;
  const inboxTarget: SidebarTarget = { kind: 'inbox', id: '' };

  const archiveGroup = (g: SidebarArchiveGroup) => {
    const key = `ag:${g.key}`;
    const isOpen = open[key] ?? false;
    const color = colorOf(g.colors);
    const target: SidebarTarget = { kind: 'archivedProject', id: g.slug ?? '' };
    const context: SidebarContext = g.restorable ? 'archive.project' : 'archive.group';
    return (
      <div key={key} role="group">
        <div
          {...rowProps(key, 2, 'archive')}
          aria-expanded={isOpen}
          className="row archive-group"
          onClick={() => toggle(key, isOpen)}
          onContextMenu={(e) => {
            e.preventDefault();
            openMenu(e, context, target);
          }}
        >
          <span className="row-icon">
            <Chevron open={isOpen} />
          </span>
          <span className="dot" style={color ? { background: color } : undefined} />
          <span className="row-label">
            {g.emoji ? `${g.emoji} ` : ''}
            {g.label}
          </span>
          {g.note && <span className="row-note">{g.note}</span>}
          {g.restorable && <RowMore onOpen={(e) => openMenu(e, context, target)} />}
        </div>
        {isOpen && (
          <div role="group">
            {g.items.map((it) => {
              const ik = `ai:${it.id}`;
              const itOpen = open[ik] ?? false;
              const t: SidebarTarget = { kind: 'archivedItem', id: it.id };
              return (
                <div key={ik} role="group">
                  <div
                    {...rowProps(ik, 3, key)}
                    {...(it.sessions.length ? { 'aria-expanded': itOpen } : {})}
                    className="row item"
                    title={it.tooltip}
                    onClick={() => it.sessions.length && toggle(ik, itOpen)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      openMenu(e, 'archive.item', t);
                    }}
                  >
                    <span className="row-icon">{it.sessions.length ? <Chevron open={itOpen} /> : null}</span>
                    <span className="row-label">{it.label}</span>
                    <RowMore onOpen={(e) => openMenu(e, 'archive.item', t)} />
                  </div>
                  {itOpen && sessionList(it.sessions, 4, ik, 'archivedSession')}
                </div>
              );
            })}
            {sessionList(g.sessions, 3, key, 'archivedSession')}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="sidebar" ref={rootRef} role="tree" aria-label="AgentDesk" onKeyDown={onKeyDown}>
      {model.notices.map((n) => (
        <div key={n.text} className={`notice notice-${n.level}`} title={n.tooltip}>
          {n.level === 'info' ? <Pulse /> : <Attention />}
          <span>{n.text}</span>
        </div>
      ))}

      {model.filter !== undefined && (
        <div className="filter-bar">
          <span className="filter-text" title={model.filter}>
            Filter: <strong>{model.filter}</strong>
          </span>
          <button
            type="button"
            className="link"
            onClick={() => post({ type: 'global', command: 'agentdesk.clearTreeFilter' })}
          >
            Clear
          </button>
        </div>
      )}
      {model.filterEmpty && <div className="quiet-note">Nothing matches.</div>}

      {model.live.length > 0 && (
        <section className="live" aria-label="Live sessions">
          <div className="section-title">
            <Pulse />
            <span>Live</span>
            <span className="section-count">{model.live.length}</span>
          </div>
          {model.live.map((l) => {
            const key = `l:${l.sessionId}`;
            const color = colorOf(l.colors);
            return (
              <div
                key={key}
                {...rowProps(key, 1)}
                className={`row live-row state-${l.status}`}
                title={[l.title, l.where, l.owner && `in ${l.owner}`].filter(Boolean).join('\n')}
                onClick={() => post({ type: 'openLive', sessionId: l.sessionId })}
              >
                <span className="row-icon">{l.status === 'running' ? <Spinner /> : <Attention />}</span>
                <span className="row-label">{l.title}</span>
                {l.where && (
                  <span className="row-note">
                    {color && <span className="dot" style={{ background: color }} />}
                    {l.where}
                  </span>
                )}
                {l.owner && <span className="row-note">in {l.owner}</span>}
              </div>
            );
          })}
        </section>
      )}

      {empty ? (
        <div className="empty">
          <div className="empty-title">No projects yet</div>
          <div className="empty-text">A project groups work items and their chat sessions, e.g. one per product.</div>
          <button
            type="button"
            className="primary"
            onClick={() => post({ type: 'global', command: 'agentdesk.newProject' })}
          >
            New Project
          </button>
        </div>
      ) : (
        <div className="projects">{model.projects.map(projectBlock)}</div>
      )}

      {model.unfiled.length > 0 && (
        <section className="unfiled">
          <div
            {...rowProps(unfiledKey, 1)}
            aria-expanded={unfiledOpen}
            className="row section-row"
            title="Sessions without a work item"
            onClick={() => toggle(unfiledKey, unfiledOpen)}
            onContextMenu={(e) => {
              e.preventDefault();
              openMenu(e, 'inbox', inboxTarget);
            }}
          >
            <span className="row-icon">
              <Chevron open={unfiledOpen} />
            </span>
            <Tray />
            <span className="row-label">Unfiled</span>
            <span className="section-count">{model.unfiled.length}</span>
            <RowMore onOpen={(e) => openMenu(e, 'inbox', inboxTarget)} />
          </div>
          {unfiledOpen && <div role="group">{sessionList(model.unfiled, 2, unfiledKey, 'session')}</div>}
        </section>
      )}

      <div className="spacer" />

      {model.hasArchive && (
        <section className="archive">
          <div
            {...rowProps('archive', 1)}
            aria-expanded={archiveOpen}
            className="row section-row"
            onClick={toggleArchive}
          >
            <span className="row-icon">
              <Chevron open={archiveOpen} />
            </span>
            <ArchiveBox />
            <span className="row-label">Archive</span>
          </div>
          {archiveOpen &&
            (model.archive ? (
              <div role="group">{model.archive.map(archiveGroup)}</div>
            ) : (
              <div className="quiet-note">Loading…</div>
            ))}
        </section>
      )}

      {menu && <CardMenu x={menu.x} y={menu.y} entries={menu.entries} onClose={() => setMenu(undefined)} />}
    </div>
  );
}

function SessionIcon({ s }: { s: SidebarSession }) {
  if (s.state === 'running') return <Spinner />;
  if (s.state === 'needs-input') return <Attention />;
  if (s.state === 'error') return <ErrorMark />;
  if (s.state === 'done') return <Check />;
  if (s.external) return <External />;
  return <Chat />;
}

function RowMore({ onOpen }: { onOpen(e: { clientX: number; clientY: number }): void }) {
  return (
    <button
      type="button"
      tabIndex={-1}
      className="icon-btn row-more-btn"
      title="More actions"
      aria-label="More actions"
      onClick={(e: MouseEvent<HTMLButtonElement>) => {
        e.stopPropagation();
        const r = e.currentTarget.getBoundingClientRect();
        onOpen({ clientX: r.left, clientY: r.bottom });
      }}
    >
      <More />
    </button>
  );
}
