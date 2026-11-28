// Work item detail panel (S-12). The host pushes a whole ItemView; the
// panel renders one component per section, so later slices append
// sections or actions without reshaping the rest: S-13 context-file
// actions and pins (ContextSection, PinsSection: done), S-14 drop zone
// (ContextDropZone around the panel: done), S-26 handoff with "Continue"
// (HandoffSection) and files touched across sessions (FilesTouchedSection).
//
// Notes and handoff render with the chat's markdown renderer (markdown-it,
// html: false). Its code-block toolbar posts chat messages through
// PostContext; they are mapped to this panel's protocol here.

import { type ReactNode, useCallback, useEffect, useState } from 'react';
import type { WebviewToHost as ChatWebviewToHost } from '../../../src/shared/protocol/chat';
import {
  type ItemContextFile,
  type ItemPin,
  type ItemSession,
  type ItemTouchedFile,
  type ItemView,
  type ItemWebviewToHost,
  parseItemHostMessage,
} from '../../../src/shared/protocol/item';
import { PostContext } from '../chat/CodeBlock';
import { Markdown } from '../chat/Markdown';
import { ContextDropZone } from './ContextDropZone';

export interface ItemAppProps {
  post(message: ItemWebviewToHost): void;
}

type State = { kind: 'loading' } | { kind: 'view'; view: ItemView } | { kind: 'gone' };

export function ItemApp({ post }: ItemAppProps) {
  const [state, setState] = useState<State>({ kind: 'loading' });

  useEffect(() => {
    const onMessage = (event: MessageEvent<unknown>): void => {
      const parsed = parseItemHostMessage(event.data);
      if (!parsed.ok) {
        console.warn('AgentDesk item panel: ignored a malformed message', parsed.error);
        return;
      }
      const msg = parsed.message;
      if (msg.type === 'view') setState({ kind: 'view', view: msg.view });
      else if (msg.type === 'gone') setState({ kind: 'gone' });
      // drop* messages: ContextDropZone listens for them itself.
    };
    window.addEventListener('message', onMessage);
    post({ type: 'ready' });
    return () => window.removeEventListener('message', onMessage);
  }, [post]);

  const codePost = useCallback(
    (m: ChatWebviewToHost) => {
      if (m.type === 'copyCode' || m.type === 'insertCode') post({ type: m.type, code: m.code });
    },
    [post],
  );

  if (state.kind === 'loading') return <div className="item-empty">Loading…</div>;
  if (state.kind === 'gone') {
    return <div className="item-empty">This work item is no longer in the vault.</div>;
  }
  const { view } = state;
  return (
    <PostContext.Provider value={codePost}>
      <ContextDropZone post={post}>
        <div className="item">
          <ItemHeader view={view} />
          <NotesSection notes={view.notes} onEdit={() => post({ type: 'editNotes' })} />
          <BranchSection branch={view.branch} worktree={view.worktree} />
          <ContextSection
            files={view.contextFiles}
            onAdd={() => post({ type: 'addFiles' })}
            onPin={(name) => post({ type: 'pinContextFile', name })}
            onUnpin={(pin) => post({ type: 'unpin', pin })}
          />
          <PinsSection pins={view.pins} onUnpin={(pin) => post({ type: 'unpin', pin })} />
          <SessionsSection
            sessions={view.sessions}
            onOpen={(file) => post({ type: 'openSession', file })}
            onNew={() => post({ type: 'newSession' })}
          />
          <FilesTouchedSection
            files={view.filesTouched ?? []}
            onOpen={(path) => post({ type: 'openTouchedFile', path })}
          />
          <HandoffSection
            handoff={view.handoff}
            hasSessions={view.sessions.length > 0}
            onContinue={() => post({ type: 'continue' })}
          />
        </div>
      </ContextDropZone>
    </PostContext.Provider>
  );
}

export function Section({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  const id = `section-${title.toLowerCase().replace(/\W+/g, '-')}`;
  return (
    <section className="item-section" aria-labelledby={id}>
      <div className="section-head">
        <h2 id={id}>{title}</h2>
        {actions && <div className="section-actions">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

function ItemHeader({ view }: { view: ItemView }) {
  return (
    // Project color from the model (theme-kind hex), set through CSSOM, which the CSP allows.
    <header className="item-header" style={view.color ? { borderLeftColor: view.color } : undefined}>
      <div className="item-title-line">
        {view.key && <span className="item-key">{view.key}</span>}
        <h1 className="item-title">{view.title}</h1>
      </div>
      <div className="item-meta">
        <span className="item-project">{view.projectName}</span>
        {view.phase && <span className="item-phase">{view.phase}</span>}
        {view.archived && <span className="item-phase">Archived</span>}
        {view.labels.map((l) => (
          <span
            key={l.name}
            className="item-label"
            style={l.color ? { borderColor: l.color, color: l.color } : undefined}
          >
            {l.name}
          </span>
        ))}
      </div>
      {view.warning && <div className="item-warning">item.md: {view.warning}</div>}
    </header>
  );
}

function NotesSection({ notes, onEdit }: { notes: string; onEdit(): void }) {
  return (
    <Section
      title="Notes"
      actions={
        <button type="button" onClick={onEdit}>
          Edit Notes
        </button>
      }
    >
      {notes.trim() ? <Markdown text={notes} /> : <p className="item-none">No notes yet.</p>}
    </Section>
  );
}

function BranchSection({ branch, worktree }: { branch?: string; worktree?: string }) {
  return (
    <Section title="Branch">
      {branch || worktree ? (
        <dl className="item-fields">
          {branch && (
            <>
              <dt>Branch</dt>
              <dd className="mono">{branch}</dd>
            </>
          )}
          {worktree && (
            <>
              <dt>Worktree</dt>
              <dd className="mono">{worktree}</dd>
            </>
          )}
        </dl>
      ) : (
        <p className="item-none">No branch or worktree.</p>
      )}
    </Section>
  );
}

export interface ContextSectionProps {
  files: readonly ItemContextFile[];
  onAdd(): void;
  onPin(name: string): void;
  /** Unpins `vault:context/<name>`. */
  onUnpin(pin: string): void;
}

export function ContextSection({ files, onAdd, onPin, onUnpin }: ContextSectionProps) {
  return (
    <Section
      title="Context Files"
      actions={
        <button type="button" onClick={onAdd}>
          Add Files…
        </button>
      }
    >
      {files.length ? (
        <ul className="item-list">
          {files.map((f) => (
            <li key={f.name} className="item-row">
              <span className="row-main">{f.name}</span>
              <span className="row-side">{formatSize(f.size)}</span>
              <button
                type="button"
                className={`pin-toggle${f.pinned ? ' pinned' : ''}`}
                aria-pressed={f.pinned ?? false}
                title={f.pinned ? 'Unpin: no longer include in new sessions' : 'Pin: include in every new session'}
                onClick={() => (f.pinned ? onUnpin(`vault:context/${f.name}`) : onPin(f.name))}
              >
                {f.pinned ? 'Unpin' : 'Pin'}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="item-none">No context files.</p>
      )}
    </Section>
  );
}

/** Every pin of the item (context files and repo files), with missing ones marked. */
export function PinsSection({ pins, onUnpin }: { pins: readonly ItemPin[]; onUnpin(pin: string): void }) {
  return (
    <Section title="Pinned">
      {pins.length ? (
        <ul className="item-list">
          {pins.map((p) => (
            <li key={p.pin} className={`item-row${p.missing ? ' pin-missing' : ''}`} title={p.pin}>
              <span className="row-main mono">{p.label}</span>
              {p.missing && <span className="row-side">missing</span>}
              <button type="button" className="pin-toggle pinned" onClick={() => onUnpin(p.pin)}>
                Unpin
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="item-none">Nothing pinned. Pinned files are included in every new session of this item.</p>
      )}
    </Section>
  );
}

const LIVE_TEXT = { running: 'Running', 'needs-input': 'Needs input' } as const;

function SessionsSection({
  sessions,
  onOpen,
  onNew,
}: {
  sessions: readonly ItemSession[];
  onOpen(file: string): void;
  onNew(): void;
}) {
  return (
    <Section
      title="Sessions"
      actions={
        <button type="button" onClick={onNew}>
          New Session
        </button>
      }
    >
      {sessions.length ? (
        <ul className="item-list">
          {sessions.map((s) => (
            <li key={s.file}>
              <button type="button" className="item-row session-row" onClick={() => onOpen(s.file)} title={s.file}>
                <span className="row-main">
                  {s.live && (
                    <span
                      className={`live-dot live-${s.live}`}
                      role="img"
                      aria-label={LIVE_TEXT[s.live]}
                      title={LIVE_TEXT[s.live]}
                    />
                  )}
                  {s.title}
                </span>
                <span className="row-side">
                  {[s.provider ?? 'unknown provider', s.status, formatDate(s.updated)].filter(Boolean).join(' · ')}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="item-none">No sessions yet.</p>
      )}
    </Section>
  );
}

/** S-26: one row per file touched by any session; a click opens the newest session's diff. */
export function FilesTouchedSection({
  files,
  onOpen,
}: {
  files: readonly ItemTouchedFile[];
  onOpen(path: string): void;
}) {
  return (
    <Section title="Files Touched">
      {files.length ? (
        <ul className="item-list">
          {files.map((f) => {
            const by = f.sessions.map((s) => s.title).join(', ');
            const side = f.sessions.length === 1 ? by : `${f.sessions.length} sessions: ${by}`;
            return (
              <li key={f.path ?? f.label}>
                {f.path ? (
                  <button
                    type="button"
                    className="item-row session-row"
                    onClick={() => onOpen(f.path!)}
                    title={`${f.path}\nOpens the diff of "${f.sessions[0]!.title}"`}
                  >
                    <span className="row-main mono">{f.label}</span>
                    <span className="row-side">{side}</span>
                  </button>
                ) : (
                  <div
                    className="item-row"
                    title="The folder of these sessions is not known; the file cannot be opened."
                  >
                    <span className="row-main mono">{f.label}</span>
                    <span className="row-side">{side}</span>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="item-none">No files touched yet.</p>
      )}
    </Section>
  );
}

export function HandoffSection({
  handoff,
  hasSessions,
  onContinue,
}: {
  handoff?: string;
  hasSessions: boolean;
  onContinue(): void;
}) {
  const has = !!handoff?.trim();
  return (
    <Section
      title="Handoff"
      actions={
        <button
          type="button"
          onClick={onContinue}
          title={
            has
              ? 'Start a new session with this handoff as context'
              : hasSessions
                ? 'Resume the last session'
                : 'Start a new session'
          }
        >
          Continue
        </button>
      }
    >
      {has ? (
        <Markdown text={handoff!} />
      ) : (
        <p className="item-none">No handoff yet. Use Wrap Up in a session to write one.</p>
      )}
    </Section>
  );
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function formatDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : dateFormat.format(d);
}
