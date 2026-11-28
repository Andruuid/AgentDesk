// In-window status bus (S-21). No vscode import.
//
// Local side: the chat status module (ui/chat/sessionStatus.ts) reports the
// status of every session live in this window with `set`; `remove` when its
// panel closes. Remote side: the StatusPublisher feeds the live sessions of
// the other windows (from `<globalStorage>/runtime/status/`) with
// `setRemote`. The bus is the LiveStatusSource handed to
// `ctx.liveStatus.provide` (S-11 relay): tree, badge, board and Today read
// the merged view. A local entry wins over a remote one with the same id.

import { Emitter } from '../../providers/emitter';
import type { Disposable } from '../../providers/types';
import type { LiveStatus, LiveStatusSource } from './liveStatus';
import { isLiveStatus, type SessionState, type StatusInput } from './statusMachine';

/** Facts about a session that travel with its status. */
export interface SessionInfo {
  /** Work item id (`<projectSlug>/<folder>`); undefined = Inbox. */
  readonly workItem?: string;
  readonly title?: string;
}

/** A session live in some window. */
export interface LiveEntry extends SessionInfo {
  readonly sessionId: string;
  readonly status: LiveStatus;
  /** Workspace folder name of the owning window. */
  readonly folder: string;
  readonly pid: number;
  /** True when this window owns the session. */
  readonly local: boolean;
}

/** One local status change, for the publisher and notifications. */
export interface LocalStatusChange {
  readonly sessionId: string;
  readonly previous: SessionState | undefined;
  /** Undefined when the session left this window (panel closed). */
  readonly status: SessionState | undefined;
  readonly cause?: StatusInput;
  readonly info: SessionInfo;
}

interface LocalState {
  status: SessionState;
  info: SessionInfo;
}

export class StatusBus implements LiveStatusSource, Disposable {
  private readonly local = new Map<string, LocalState>();
  private remote = new Map<string, LiveEntry>();
  private readonly changed = new Emitter<void>();
  private readonly localChanged = new Emitter<LocalStatusChange>();
  /** Fires on every local change (status of a session owned by this window). */
  readonly onDidChangeLocal = this.localChanged.event;

  constructor(
    /** Workspace folder name of this window, as other windows show it. */
    readonly folder: string,
    readonly pid: number = process.pid,
  ) {}

  onDidChange(listener: () => void): Disposable {
    return this.changed.event(listener);
  }

  statusOf(sessionId: string): LiveStatus | undefined {
    return this.entry(sessionId)?.status;
  }

  /** The live entry of a session in any window; undefined when not live. */
  entry(sessionId: string): LiveEntry | undefined {
    const l = this.local.get(sessionId);
    if (l) return isLiveStatus(l.status) ? this.localEntry(sessionId, l) : undefined;
    return this.remote.get(sessionId);
  }

  /** Window that has the session open, live or not: local wins; remote only while live there. */
  ownerOf(sessionId: string): { folder: string; pid: number; local: boolean } | undefined {
    if (this.local.has(sessionId)) return { folder: this.folder, pid: this.pid, local: true };
    const r = this.remote.get(sessionId);
    return r && { folder: r.folder, pid: r.pid, local: false };
  }

  /** Every live session of every window. */
  all(): LiveEntry[] {
    const out: LiveEntry[] = [];
    for (const [id, l] of this.local) if (isLiveStatus(l.status)) out.push(this.localEntry(id, l));
    for (const [id, r] of this.remote) if (!this.local.has(id)) out.push(r);
    return out;
  }

  /** Live entries owned by this window (what the publisher writes). */
  localLive(): LiveEntry[] {
    return this.all().filter((e) => e.local);
  }

  /** Local status of a session owned by this window, live or not. */
  localStatus(sessionId: string): SessionState | undefined {
    return this.local.get(sessionId)?.status;
  }

  set(sessionId: string, status: SessionState, info: SessionInfo = {}, cause?: StatusInput): void {
    const prev = this.local.get(sessionId);
    if (prev && prev.status === status && sameInfo(prev.info, info)) return;
    this.local.set(sessionId, { status, info });
    this.localChanged.fire({ sessionId, previous: prev?.status, status, cause, info });
    if (isLiveStatus(status) || (prev && isLiveStatus(prev.status)) || this.remote.has(sessionId)) {
      this.changed.fire();
    }
  }

  remove(sessionId: string): void {
    const prev = this.local.get(sessionId);
    if (!prev) return;
    this.local.delete(sessionId);
    this.localChanged.fire({ sessionId, previous: prev.status, status: undefined, info: prev.info });
    if (isLiveStatus(prev.status) || this.remote.has(sessionId)) this.changed.fire();
  }

  /** Replaces the other windows' live sessions; fires only when something differs. */
  setRemote(entries: readonly Omit<LiveEntry, 'local'>[]): void {
    const next = new Map<string, LiveEntry>();
    for (const e of entries) if (e.pid !== this.pid) next.set(e.sessionId, { ...e, local: false });
    if (sameRemote(this.remote, next)) return;
    this.remote = next;
    this.changed.fire();
  }

  dispose(): void {
    this.changed.dispose();
    this.localChanged.dispose();
  }

  private localEntry(sessionId: string, l: LocalState): LiveEntry {
    return {
      sessionId,
      status: l.status as LiveStatus,
      folder: this.folder,
      pid: this.pid,
      local: true,
      ...l.info,
    };
  }
}

function sameInfo(a: SessionInfo, b: SessionInfo): boolean {
  return a.workItem === b.workItem && a.title === b.title;
}

function sameRemote(a: ReadonlyMap<string, LiveEntry>, b: ReadonlyMap<string, LiveEntry>): boolean {
  if (a.size !== b.size) return false;
  for (const [id, x] of a) {
    const y = b.get(id);
    if (!y || x.status !== y.status || x.folder !== y.folder || x.pid !== y.pid || !sameInfo(x, y)) return false;
  }
  return true;
}
