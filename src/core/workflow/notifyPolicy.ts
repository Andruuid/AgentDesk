// When a session's status change becomes a notification (S-21). Pure.
//
// Only the owning window asks (the change comes from its local status bus).
// A session that finishes (running → idle, not stopped by the user), fails
// (→ error) or needs input (→ needs-input) notifies, unless its panel is
// visible and focused, `agentdesk.notifications` is off, or the project has
// `notify: false`.

import type { SessionState, StatusInput } from '../session/statusMachine';

export type NotifyReason = 'finished' | 'needs-input' | 'failed';

export interface NotifyContext {
  /** The session's panel is visible, active and its window has focus. */
  readonly panelFocused: boolean;
  /** `agentdesk.notifications` (default true). */
  readonly settingEnabled: boolean;
  /** `notify` of the session's project; undefined (absent, Inbox) = on. */
  readonly projectNotify: boolean | undefined;
}

/** What kind of change this is, if one that can notify. */
export function notifyReason(
  previous: SessionState | undefined,
  next: SessionState | undefined,
  cause?: StatusInput,
): NotifyReason | undefined {
  if (next === 'needs-input' && previous !== 'needs-input') return 'needs-input';
  if (next === 'error' && (previous === 'running' || previous === 'needs-input')) return 'failed';
  if (next === 'idle' && (previous === 'running' || previous === 'needs-input')) {
    if (cause?.type === 'done' && cause.reason === 'aborted') return undefined;
    return 'finished';
  }
  return undefined;
}

export function shouldNotify(reason: NotifyReason | undefined, ctx: NotifyContext): reason is NotifyReason {
  if (!reason) return false;
  if (!ctx.settingEnabled || ctx.projectNotify === false) return false;
  return !ctx.panelFocused;
}

export function notifyMessage(reason: NotifyReason, title: string): string {
  switch (reason) {
    case 'finished':
      return `AgentDesk: "${title}" has finished.`;
    case 'needs-input':
      return `AgentDesk: "${title}" needs your input.`;
    case 'failed':
      return `AgentDesk: "${title}" stopped with an error.`;
  }
}
