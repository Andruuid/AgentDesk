// Mode picker (message box toolbar, Shift+Tab) and the plan card. No vscode
// import.
//
// - The picker starts at the session's recorded `mode` (resume) or
//   `agentdesk.defaultMode` (new session); the session starts in it
//   (`StartSessionOptions.mode`). A change calls `session.setMode` at once
//   (mid-turn too) and is recorded in the front-matter (`mode`, omitted for
//   `default`; saved at the next turn end).
// - A mode the session can't do (`unsupportedModes`, e.g. vscode.lm has no
//   plan mode) is offered disabled with the reason; a recorded one falls
//   back to `default`. A session without `setMode` gets a disabled picker.
// - Plan card: `planApproval` events wait here until the webview answers
//   (`planAnswer` → `session.respondPlan`); they are posted again when the
//   webview reloads, like permission prompts. The session switches its own
//   mode on approval; its `planResolved` updates the picker.

import { modeAfterPlan } from '../../providers/modes';
import type { AgentEvent, AgentMode, AgentSession } from '../../providers/types';
import { MODE_CHOICES, type HostToWebview } from '../../shared/protocol/chat';
import type { ChatModule, ModuleMessage } from './chatController';

export const NO_MODES_REASON = 'This provider has no modes.';

type PlanApproval = Extract<AgentEvent, { type: 'planApproval' }>;

export interface ModeChoiceOptions {
  session: Pick<AgentSession, 'setMode' | 'unsupportedModes' | 'respondPlan'>;
  initial: AgentMode;
  view: { post(msg: HostToWebview): void };
  /** Records the mode in the session front-matter (`default` = removed). */
  record(mode: AgentMode): void;
}

export class ModeChoiceModule implements ChatModule {
  private mode: AgentMode;
  private readonly pending = new Map<string, PlanApproval>();

  constructor(private readonly o: ModeChoiceOptions) {
    this.mode = this.available(o.initial) ? o.initial : 'default';
  }

  get current(): AgentMode {
    return this.mode;
  }

  onReady(): void {
    this.post();
    if (this.pending.size) this.o.view.post({ type: 'stream', events: [...this.pending.values()] });
  }

  onEvent(e: AgentEvent): void {
    if (e.type === 'planApproval') this.pending.set(e.requestId, e);
    else if (e.type === 'planResolved') {
      this.pending.delete(e.requestId);
      const next = modeAfterPlan(e.decision);
      if (next && next !== this.mode) {
        this.mode = next;
        this.o.record(next);
        this.post();
      }
    } else if (e.type === 'done' || e.type === 'error') this.pending.clear();
  }

  onWebviewMessage(msg: ModuleMessage): void {
    if (msg.type === 'planAnswer') {
      if (this.pending.has(msg.requestId)) this.o.session.respondPlan?.(msg.requestId, msg.decision, msg.feedback);
      return;
    }
    if (msg.type !== 'setMode') return;
    const setMode = this.o.session.setMode?.bind(this.o.session);
    if (setMode && msg.mode !== this.mode && this.available(msg.mode)) {
      this.mode = msg.mode;
      setMode(msg.mode);
      this.o.record(msg.mode);
    }
    this.post();
  }

  dispose(): void {
    this.pending.clear();
  }

  private available(mode: AgentMode): boolean {
    return !!this.o.session.setMode && !this.o.session.unsupportedModes?.[mode];
  }

  private post(): void {
    const s = this.o.session;
    if (!s.setMode) {
      this.o.view.post({ type: 'mode', mode: this.mode, choices: [], reason: NO_MODES_REASON });
      return;
    }
    const choices = MODE_CHOICES.map((id) => {
      const reason = s.unsupportedModes?.[id];
      return { id, available: !reason, ...(reason ? { reason } : {}) };
    });
    this.o.view.post({ type: 'mode', mode: this.mode, choices });
  }
}
