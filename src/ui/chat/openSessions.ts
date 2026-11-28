// Sessions open in a chat panel in this window (S-19). The chat feature adds
// them; the sessions feature asks here first, so Rename and Move to Work
// Item on an open session go through its panel's writer (and the panel keeps
// saving to the new path). S-21 adds focus (notifications) and Mark as Done.

import type { WrapUpResult } from './wrapUp';

export interface OpenSession {
  readonly sessionId: string;
  /** Current file; undefined until the first turn was saved. */
  readonly file: string | undefined;
  reveal(): void;
  rename(title: string): Promise<void>;
  /** Moves to another `sessions/` folder; `workItem` undefined = Inbox. */
  moveTo(dir: string, workItem: string | undefined): Promise<void>;
  /** S-21: its panel is the active editor tab. */
  active(): boolean;
  /** S-21: its panel is visible, active and the window focused. */
  focused(): boolean;
  /** S-21 "Mark as Done"; absent for a read-only panel (edited on disk instead). */
  markDone?(): Promise<void>;
  /** S-26 "Wrap Up" (chat/wrapUp.ts); absent for a read-only panel. Never throws. */
  wrapUp?(): Promise<WrapUpResult>;
}

export class OpenSessions {
  private readonly byId = new Map<string, OpenSession>();

  add(session: OpenSession): { dispose(): void } {
    this.byId.set(session.sessionId, session);
    return { dispose: () => this.byId.get(session.sessionId) === session && this.byId.delete(session.sessionId) };
  }

  get(sessionId: string): OpenSession | undefined {
    return this.byId.get(sessionId);
  }

  all(): readonly OpenSession[] {
    return [...this.byId.values()];
  }
}
