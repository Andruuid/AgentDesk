// Builds a session transcript from provider events (S-19). Pure: no fs, no
// vscode. The chat persistence module feeds it the user's messages and every
// AgentEvent, and writes the document when `apply` reports a turn end
// (performance rule 6: written at turn end / done / error only).
//
// Mapped today: user messages, the final assistant `message`, `notice`, and
// `done` (aborted → "Stopped." notice) / `error` (error notice). Deltas,
// `status` and `usage` never reach the transcript.
// S-22: `toolCall` opens a `tool` turn (a `shell` turn for kind `shell`)
// that its `toolResult` completes with the full output, so a tool's
// permission and file edit come after it; a call with no result by turn
// end is recorded as not finished. `permission` + `permissionResolved`
// (or a rule's `permissionResolved` alone) → a `permission` turn.
// `fileEdit` with `phase: 'applied'` → a `fileEdit` turn with a unified
// diff (built from before/after when the provider gives none).
// Plan mode: `planApproval` → an assistant turn with the plan (searchable,
// and resent on replay); `planResolved` → an info notice with the answer.
// S-25: a user turn lists the names of its attached files (`attachments`);
// their content is in the request only, never in the transcript.

import { unifiedDiff } from '../agent/unifiedDiff';
import type { AgentEvent, HistoryTurn, PlanDecision, ToolKind } from '../../providers/types';
import type { AssistantTurn, SessionDocument, ShellTurn, ToolTurn, Turn } from './sessionFile';

export const STOPPED_TEXT = 'Stopped.';
export const UNFINISHED_TOOL_TEXT = 'The tool did not finish.';
/** First line of a saved plan (an assistant turn). */
export const PLAN_HEADING = '**Plan**';

/** The saved line for a plan answer. */
export function planAnswerText(decision: PlanDecision, feedback?: string): string {
  if (decision === 'approveAcceptEdits') return 'Plan approved: edit automatically.';
  if (decision === 'approveDefault') return 'Plan approved: ask before edits.';
  return feedback ? `Kept planning: ${feedback}` : 'Kept planning.';
}

interface PendingPermission {
  kind: ToolKind;
  title: string;
  path?: string;
  command?: string;
}

export class TranscriptRecorder {
  /** Assistant turns of the running turn, by provider message id. */
  private readonly assistantByMessage = new Map<string, AssistantTurn>();
  /** Tool / shell turns of the running turn waiting for their result, by call id. */
  private readonly toolByCall = new Map<string, ToolTurn | ShellTurn>();
  private readonly permissionByRequest = new Map<string, PendingPermission>();

  constructor(
    readonly doc: SessionDocument,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** True once the transcript has a user message and an assistant reply. */
  get hasExchange(): boolean {
    return firstExchange(this.doc.turns) !== undefined;
  }

  /** S-25: `attachments` = names of the attached files (`@src/a.ts`, `#ticket.md`), never their content. */
  userMessage(text: string, attachments?: readonly string[]): void {
    this.assistantByMessage.clear();
    this.push({
      kind: 'user',
      text,
      at: this.stamp(),
      ...(attachments?.length ? { attachments: [...attachments] } : {}),
    });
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
      case 'toolCall':
        this.toolCall(e);
        return undefined;
      case 'toolResult': {
        const turn = this.toolByCall.get(e.callId);
        if (!turn) return undefined;
        this.toolByCall.delete(e.callId);
        turn.output = e.output;
        if (turn.kind === 'tool') {
          turn.ok = e.ok;
          if (e.error) turn.error = e.error;
        } else if (e.exitCode !== undefined) turn.exitCode = e.exitCode;
        return undefined;
      }
      case 'permission':
        this.permissionByRequest.set(e.requestId, {
          kind: e.kind,
          title: e.title,
          ...(e.path ? { path: e.path } : {}),
          ...(e.command ? { command: e.command } : {}),
        });
        return undefined;
      case 'permissionResolved': {
        const asked = this.permissionByRequest.get(e.requestId);
        this.permissionByRequest.delete(e.requestId);
        const what = asked ?? { kind: e.kind ?? 'other', title: e.title ?? '', path: e.path, command: e.command };
        this.push({
          kind: 'permission',
          requestId: e.requestId,
          toolKind: what.kind,
          title: what.title,
          ...(what.path ? { path: what.path } : {}),
          ...(what.command ? { command: what.command } : {}),
          decision: e.decision,
          by: e.by,
          at: this.stamp(),
        });
        return undefined;
      }
      case 'planApproval': {
        const turn: AssistantTurn = {
          kind: 'assistant',
          text: `${PLAN_HEADING}

${e.plan}`,
          at: this.stamp(),
        };
        if (this.doc.meta.model) turn.model = this.doc.meta.model;
        this.push(turn);
        return undefined;
      }
      case 'planResolved':
        this.push({
          kind: 'notice',
          level: 'info',
          code: 'plan',
          text: planAnswerText(e.decision, e.feedback),
          at: this.stamp(),
        });
        return undefined;
      case 'fileEdit':
        if (e.phase !== 'applied') return undefined;
        this.push({
          kind: 'fileEdit',
          ...(e.callId ? { callId: e.callId } : {}),
          path: e.path,
          op: e.op,
          diff:
            e.diff ??
            unifiedDiff(
              e.op === 'create' ? undefined : (e.before ?? ''),
              e.op === 'delete' ? undefined : (e.after ?? ''),
              {
                path: e.path,
              },
            ),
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

  private toolCall(e: Extract<AgentEvent, { type: 'toolCall' }>): void {
    const at = this.stamp();
    const command = (e.input as { command?: unknown } | null | undefined)?.command;
    const turn: ToolTurn | ShellTurn =
      e.kind === 'shell' && typeof command === 'string'
        ? { kind: 'shell', callId: e.callId, command, output: '', at }
        : {
            kind: 'tool',
            callId: e.callId,
            tool: e.tool,
            toolKind: e.kind,
            title: e.title,
            ...(e.input !== undefined ? { input: e.input } : {}),
            ok: false,
            output: '',
            at,
          };
    this.toolByCall.set(e.callId, turn);
    this.push(turn);
  }

  private endTurn(status: string): 'turnEnd' {
    this.assistantByMessage.clear();
    for (const turn of this.toolByCall.values()) {
      if (turn.kind === 'tool') turn.error = UNFINISHED_TOOL_TEXT;
      else turn.output ||= UNFINISHED_TOOL_TEXT;
    }
    this.toolByCall.clear();
    this.permissionByRequest.clear();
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
