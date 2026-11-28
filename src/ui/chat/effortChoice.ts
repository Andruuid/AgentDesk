// Reasoning effort (chat header slider). No vscode import.
//
// The slider starts at the session's recorded `effort` (resume) or
// `agentdesk.defaultReasoningEffort` (new session); the session starts with
// it (`StartSessionOptions.effort`). A change calls `session.setEffort` and
// applies from the next message; it is recorded in the front-matter
// (`effort`, saved at the next turn end). Providers without `setEffort`
// (vscode.lm) get a disabled slider. When the current model lists its
// effort levels (`ModelInfo.efforts`) and lacks the chosen one, a note says
// what is sent instead (or that nothing is).

import { mapEffort } from '../../providers/effort';
import type { AgentEvent, AgentSession, EffortLevel, ModelInfo } from '../../providers/types';
import { EFFORT_CHOICES, type EffortChoice, type HostToWebview } from '../../shared/protocol/chat';
import type { ChatModule, ModuleMessage } from './chatController';
import { findModel } from './modelChoice';

export const NO_EFFORT_REASON = 'This provider has no reasoning effort setting.';

/** `default` → undefined (send nothing). */
export function effortLevel(e: EffortChoice): EffortLevel | undefined {
  return e === 'default' ? undefined : e;
}

/** A front-matter / settings value as a slider position; anything unknown = `default`. */
export function parseEffort(v: unknown): EffortChoice {
  return typeof v === 'string' && (EFFORT_CHOICES as readonly string[]).includes(v) ? (v as EffortChoice) : 'default';
}

/** The note under the slider for `effort` on `model`; undefined when the model takes it as is (or is unknown). */
export function effortNote(effort: EffortChoice, model: ModelInfo | undefined): string | undefined {
  const level = effortLevel(effort);
  if (!level || !model?.efforts) return undefined;
  const sent = mapEffort(level, model.efforts);
  if (!sent) return `${model.label} has no reasoning effort setting, so none is sent.`;
  return sent === level ? undefined : `${model.label} has no "${level}" effort; "${sent}" is sent.`;
}

export interface EffortChoiceOptions {
  /** Undefined `setEffort` = the slider is disabled. */
  session: AgentSession;
  models: readonly ModelInfo[];
  initial: EffortChoice;
  /** The session's model id (changes with the picker and the provider's `session` events). */
  currentModel(): string | undefined;
  view: { post(msg: HostToWebview): void };
  /** Records the effort in the session front-matter (`default` = removed). */
  record(effort: EffortChoice): void;
}

export class EffortChoiceModule implements ChatModule {
  private effort: EffortChoice;
  private last = '';

  constructor(private readonly o: EffortChoiceOptions) {
    this.effort = o.initial;
  }

  onReady(): void {
    this.post(true);
  }

  onEvent(e: AgentEvent): void {
    if (e.type === 'session' && e.model) this.post(false);
  }

  onWebviewMessage(msg: ModuleMessage): void {
    if (msg.type === 'setModel') return this.post(false);
    if (msg.type !== 'setEffort') return;
    const setEffort = this.o.session.setEffort?.bind(this.o.session);
    if (setEffort && msg.effort !== this.effort) {
      this.effort = msg.effort;
      setEffort(effortLevel(msg.effort));
      this.o.record(msg.effort);
    }
    this.post(true);
  }

  private post(force: boolean): void {
    const available = !!this.o.session.setEffort;
    const note = available ? effortNote(this.effort, findModel(this.o.models, this.o.currentModel())) : undefined;
    const msg: HostToWebview = {
      type: 'effort',
      effort: this.effort,
      available,
      ...(available ? {} : { reason: NO_EFFORT_REASON }),
      ...(note ? { note } : {}),
    };
    const json = JSON.stringify(msg);
    if (!force && json === this.last) return;
    this.last = json;
    this.o.view.post(msg);
  }
}
