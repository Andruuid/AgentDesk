// Permissions (S-22): the chat module between the inline permission prompt
// in the webview and `AgentSession.respond`. No vscode import.
//
// - The webview's Approve / Deny / Always answer (`permission` message) goes
//   to the session, but only for a request that is still pending here (a
//   stale or replayed click is dropped).
// - The webview reloads when its panel is hidden and shown again: on
//   `ready` the pending prompts are posted again, so they are never lost.
// - Closing the panel disposes the session, whose broker resolves pending
//   requests as denied (permissionBroker.ts); nothing to do here.
// - The `needs-input` status comes from the status module (S-21), which
//   reads the same `permission` / `permissionResolved` events.

import type { AgentEvent, AgentSession } from '../../providers/types';
import { forWebview, type HostToWebview } from '../../shared/protocol/chat';
import type { ChatModule, ModuleMessage } from './chatController';

type PermissionEvent = Extract<AgentEvent, { type: 'permission' }>;

export class PermissionsModule implements ChatModule {
  private readonly pending = new Map<string, PermissionEvent>();

  constructor(
    private readonly session: Pick<AgentSession, 'respond'>,
    private readonly view: { post(msg: HostToWebview): void },
  ) {}

  /** Request ids waiting for an answer. */
  get pendingIds(): string[] {
    return [...this.pending.keys()];
  }

  onEvent(e: AgentEvent): void {
    if (e.type === 'permission') this.pending.set(e.requestId, e);
    else if (e.type === 'permissionResolved') this.pending.delete(e.requestId);
    else if (e.type === 'done' || e.type === 'error') this.pending.clear();
  }

  onReady(): void {
    if (!this.pending.size) return;
    this.view.post({ type: 'stream', events: [...this.pending.values()].map((e) => forWebview(e)) });
  }

  onWebviewMessage(msg: ModuleMessage): void {
    if (msg.type !== 'permission' || !this.pending.has(msg.requestId)) return;
    this.session.respond(msg.requestId, msg.decision);
  }

  dispose(): void {
    this.pending.clear();
  }
}
