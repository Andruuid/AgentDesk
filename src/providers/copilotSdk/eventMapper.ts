// Copilot SDK session events -> AgentEvent (S-35). Pure, no SDK import:
// the event shapes are the `@microsoft/copilot-sdk` 2.0.4 types
// (dist/generated/session-events.d.ts), checked against a live run and
// the S-00 recordings (docs/provider-events.md).
//
// The stream is noisy (model.* telemetry, MCP, skills, usage...), so only
// an allow-list is mapped and everything else is dropped. One mapper per
// session; `beginTurn` before each send. The turn ends at `session.idle`
// (`done`, `aborted` flag) or `session.error` (`error`), whichever comes
// first; an `assistant.message` that never arrived (Stop mid-stream) is
// sent as `message` from its deltas, so the transcript keeps the text.
// Assistant events outside a turn are dropped. Tools, permissions and file
// edits are S-36.

import type { AgentErrorCode, AgentEvent } from '../types';

/** The part of an SDK `SessionEvent` the mapper reads. */
export interface SdkEvent {
  type: string;
  data?: unknown;
  ephemeral?: boolean;
}

export interface SdkErrorData {
  errorType?: string;
  errorCode?: string;
  message?: string;
  statusCode?: number;
}

/** The user's model choice that means "let Copilot pick". */
export const AUTO_MODEL = 'auto';

export class CopilotEventMapper {
  private inTurn = false;
  /** Streamed text of messages without their final `assistant.message` yet, by messageId. */
  private readonly partial = new Map<string, string>();
  private lastText = '';
  private model: string | undefined;
  private announced: string | undefined;
  private autoPick: string | undefined;

  constructor(
    readonly sessionId: string,
    private readonly resumed: boolean,
  ) {}

  /** The model the session runs (`auto` or an id), once the SDK reported it. */
  get currentModel(): string | undefined {
    return this.model;
  }

  get turnRunning(): boolean {
    return this.inTurn;
  }

  /**
   * Starts a turn. Returns a `session` event when the model is known and
   * not yet announced (events before the chat listened are not lost).
   */
  beginTurn(): AgentEvent[] {
    this.inTurn = true;
    this.partial.clear();
    this.lastText = '';
    return this.announce();
  }

  /** Ends a running turn from outside (send failed, abort timed out). */
  endTurn(how: { aborted: true } | { error: SdkErrorData }): AgentEvent[] {
    if (!this.inTurn) return [];
    const out = this.flush();
    this.inTurn = false;
    if ('aborted' in how) out.push({ type: 'done', reason: 'aborted', text: this.lastText });
    else out.push({ type: 'error', ...mapSdkError(how.error) });
    return out;
  }

  map(e: SdkEvent): AgentEvent[] {
    const d = (e.data ?? {}) as Record<string, unknown>;
    // Text outside a turn (e.g. history a resume might replay) is already in the transcript.
    if (!this.inTurn && e.type.startsWith('assistant.')) return [];
    switch (e.type) {
      case 'session.model_change': {
        const m = str(d.newModel);
        if (m) this.model = m;
        // Outside a turn nobody may be listening yet: beginTurn announces it.
        return this.inTurn ? this.announce() : [];
      }
      case 'session.auto_mode_resolved': {
        const chosen = str(d.chosenModel);
        if (!chosen || chosen === this.autoPick) return [];
        this.autoPick = chosen;
        return [{ type: 'notice', level: 'info', code: 'autoModel', text: `Copilot auto mode picked ${chosen}.` }];
      }
      case 'assistant.message_delta': {
        const id = str(d.messageId);
        const text = str(d.deltaContent);
        if (!id || !text) return [];
        this.partial.set(id, (this.partial.get(id) ?? '') + text);
        return [{ type: 'textDelta', messageId: id, text }];
      }
      case 'assistant.reasoning_delta': {
        const id = str(d.reasoningId);
        const text = str(d.deltaContent);
        return id && text ? [{ type: 'reasoningDelta', messageId: id, text }] : [];
      }
      case 'assistant.message': {
        const id = str(d.messageId);
        if (!id) return [];
        const streamed = this.partial.get(id);
        this.partial.delete(id);
        const text = str(d.content) || streamed || '';
        // A step that only requests tools has no text.
        if (!text && streamed === undefined) return [];
        this.lastText = text;
        return [{ type: 'message', messageId: id, text }];
      }
      case 'session.warning': {
        const text = str(d.message);
        return text ? [{ type: 'notice', level: 'warning', code: str(d.warningType), text }] : [];
      }
      case 'session.error':
        return this.endTurn({ error: d as SdkErrorData });
      case 'session.idle': {
        if (!this.inTurn) return [];
        const out = this.flush();
        this.inTurn = false;
        out.push({ type: 'done', reason: d.aborted === true ? 'aborted' : 'completed', text: this.lastText });
        return out;
      }
      default:
        return [];
    }
  }

  private announce(): AgentEvent[] {
    if (!this.model || this.model === this.announced) return [];
    this.announced = this.model;
    return [{ type: 'session', sessionId: this.sessionId, model: this.model, resumed: this.resumed }];
  }

  /** `message` events for text that streamed but never got its final event. */
  private flush(): AgentEvent[] {
    const out: AgentEvent[] = [];
    for (const [messageId, text] of this.partial) {
      if (!text) continue;
      this.lastText = text;
      out.push({ type: 'message', messageId, text });
    }
    this.partial.clear();
    return out;
  }
}

/** `session.error` data (or a thrown error) -> AgentEvent error fields. */
export function mapSdkError(d: SdkErrorData): { code: AgentErrorCode; message: string; retryable: boolean } {
  const type = (d.errorType ?? '').toLowerCase();
  const detail = d.message?.trim() || 'Copilot reported an error.';
  const status = d.statusCode;
  if (type === 'authentication' || type === 'authorization' || status === 401 || status === 403) {
    return { code: 'auth', message: `Copilot rejected the sign-in. ${detail}`, retryable: false };
  }
  if (type === 'quota' || type === 'session_limits' || status === 402) {
    return { code: 'billing', message: `Copilot quota or plan limit reached. ${detail}`, retryable: false };
  }
  if (type === 'rate_limit' || status === 429) {
    return {
      code: 'rateLimit',
      message: `Copilot is rate limiting requests. Wait a moment and try again. ${detail}`,
      retryable: true,
    };
  }
  if (/\bmodel\b.*\b(not available|not found|unknown|unsupported)\b/i.test(detail)) {
    return { code: 'modelNotFound', message: `${detail} Pick another model in the header.`, retryable: true };
  }
  if (/\b(ENOTFOUND|ECONNRESET|ETIMEDOUT|ECONNREFUSED|network|fetch failed)\b/i.test(detail)) {
    return {
      code: 'network',
      message: `Copilot could not be reached. Check your connection. ${detail}`,
      retryable: true,
    };
  }
  return { code: 'unknown', message: `Copilot request failed. ${detail}`, retryable: true };
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}
