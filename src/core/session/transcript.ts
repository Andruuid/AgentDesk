// Builds a session transcript from provider events (S-19). Pure: no fs, no
// vscode. The chat persistence module feeds it the user's messages and every
// AgentEvent, and writes the document when `apply` reports a turn end
// (performance rule 6: written at turn end / done / error only).
//
// Mapped today: user messages, the final assistant `message`, `notice`, and
// `done` (aborted → "Stopped." notice) / `error` (error notice). Deltas,
// `status` and `usage` never reach the transcript. S-22/S-23/S-35–S-38 add
// tool, shell, fileEdit and permission turns here.

import type { AgentEvent, HistoryTurn } from '../../providers/types';
import type { AssistantTurn, SessionDocument, Turn } from './sessionFile';

export const STOPPED_TEXT = 'Stopped.';

export class TranscriptRecorder {
  /** Assistant turns of the running turn, by provider message id. */
  private readonly assistantByMessage = new Map<string, AssistantTurn>();

  constructor(
    readonly doc: SessionDocument,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** True once the transcript has a user message and an assistant reply. */
  get hasExchange(): boolean {
    return firstExchange(this.doc.turns) !== undefined;
  }

  userMessage(text: string): void {
    this.assistantByMessage.clear();
    this.push({ kind: 'user', text, at: this.stamp() });
  }

  /** Records one event. Returns 'turnEnd' after `done` / `error`: time to save. */
  apply(e: AgentEvent): 'turnEnd' | undefined {
    switch (e.type) {
      case 'session':
        if (e.model) this.doc.meta.model = e.model;
        return undefined;
      case 'message': {
        const existing = this.assistantByMessage.get(e.messageId);
        if (existing) {
          existing.text = e.text;
          return undefined;
        }
        const turn: AssistantTurn = { kind: 'assistant', text: e.text, at: this.stamp() };
        if (this.doc.meta.model) turn.model = this.doc.meta.model;
        this.assistantByMessage.set(e.messageId, turn);
        this.push(turn);
        return undefined;
      }
      case 'notice':
        this.push({
          kind: 'notice',
          level: e.level,
          text: e.text,
          ...(e.code ? { code: e.code } : {}),
          at: this.stamp(),
        });
        return undefined;
      case 'done':
        if (e.reason === 'aborted')
          this.push({ kind: 'notice', level: 'info', code: 'aborted', text: STOPPED_TEXT, at: this.stamp() });
        return this.endTurn('idle');
      case 'error':
        this.push({ kind: 'notice', level: 'error', code: e.code, text: e.message, at: this.stamp() });
        return this.endTurn('error');
      default:
        return undefined;
    }
  }

  private endTurn(status: string): 'turnEnd' {
    this.assistantByMessage.clear();
    this.doc.meta.status = status;
    this.doc.meta.updated = this.stamp();
    return 'turnEnd';
  }

  private push(turn: Turn): void {
    this.doc.turns.push(turn);
  }

  private stamp(): string {
    return this.now().toISOString();
  }
}

/** The first user message and the assistant reply after it, if both exist. */
export function firstExchange(turns: readonly Turn[]): { user: string; assistant: string } | undefined {
  const u = turns.findIndex((t) => t.kind === 'user');
  if (u < 0) return undefined;
  const a = turns.slice(u + 1).find((t) => t.kind === 'assistant' && t.text.trim());
  const user = turns[u];
  return a && user?.kind === 'user' && a.kind === 'assistant' ? { user: user.text, assistant: a.text } : undefined;
}

/**
 * What a resumed provider needs: user / assistant pairs, oldest first. A
 * user message that got no reply (the turn failed) is left out, as a live
 * session would have done.
 */
export function historyFromTurns(turns: readonly Turn[]): HistoryTurn[] {
  const out: HistoryTurn[] = [];
  let pending: string | undefined;
  for (const t of turns) {
    if (t.kind === 'user') pending = t.text;
    else if (t.kind === 'assistant') {
      if (pending !== undefined) out.push({ role: 'user', text: pending });
      else if (out.at(-1)?.role === 'assistant') {
        out[out.length - 1]!.text += `\n\n${t.text}`;
        continue;
      }
      out.push({ role: 'assistant', text: t.text });
      pending = undefined;
    }
  }
  return out;
}
