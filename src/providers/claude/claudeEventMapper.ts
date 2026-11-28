// Claude Agent SDK messages -> AgentEvent (S-37). Pure, no SDK import: the
// message shapes are the `@anthropic-ai/claude-agent-sdk` 0.3.332 types
// (sdk.d.ts: SDKMessage, SDKPartialAssistantMessage, SDKAssistantMessage,
// SDKResultMessage) and the S-00 recordings (docs/provider-events.md).
//
// One mapper per session; `beginTurn` before each user message. Only
// top-level messages are mapped (`parent_tool_use_id` set = a subagent).
// - `system/init` -> `session` (once per model; the model reported is the
//   user's choice from `listModels`, e.g. `haiku`, else the init's model).
// - `stream_event` text deltas (`includePartialMessages`) -> `textDelta`,
//   keyed `<API message id>#<block index>`; non-empty thinking deltas ->
//   `reasoningDelta`. The complete `assistant` text block that follows ->
//   `message` with the same key (oldest open text block of that API
//   message), so the webview replaces the streamed text.
// - `assistant {error}` (e.g. `model_not_found`) is remembered and becomes
//   the one `error` event when the `result` comes (its subtype may still say
//   success: `is_error` decides). The SDK then throws; `endTurn` ignores
//   anything after the turn ended.
// - `result` -> `usage`, then `done` (completed / maxTurns), `done aborted`
//   after an interrupt (`terminal_reason: aborted_streaming`, or
//   `abortRequested`), else `error`.
// - Text streamed but never completed (Stop mid-stream) is sent as
//   `message` before the turn ends, so the transcript keeps it.
// - Tool calls only give a transient `status` line here; tool entries,
//   permissions and files touched are S-38.

import type { AgentErrorCode, AgentEvent } from '../types';

/** The part of an SDK message the mapper reads. */
export interface ClaudeSdkMessage {
  type: string;
  subtype?: string;
  session_id?: string;
  parent_tool_use_id?: string | null;
  [key: string]: unknown;
}

interface ContentBlock {
  type?: string;
  text?: string;
  name?: string;
}

export interface ClaudeTurnError {
  message: string;
  code?: AgentErrorCode;
}

export class ClaudeEventMapper {
  private inTurn = false;
  private abortRequested = false;
  private announced: string | undefined;
  private initModel: string | undefined;
  private chosenModel: string | undefined;
  private apiMessage = '';
  /** Block index -> text key of the current API message. */
  private readonly blocks = new Map<number, string>();
  /** Streamed text by key, until its complete `assistant` block arrives. */
  private readonly partial = new Map<string, string>();
  private lastText = '';
  private pendingError: ClaudeTurnError | undefined;
  private finals = 0;

  constructor(
    readonly sessionId: string,
    private readonly resumed: boolean,
    model?: string,
  ) {
    this.chosenModel = model;
  }

  get turnRunning(): boolean {
    return this.inTurn;
  }

  /** The user's model choice (an id from `listModels`); reported with the next `session` event. */
  setModel(model: string | undefined): void {
    this.chosenModel = model;
  }

  beginTurn(): AgentEvent[] {
    this.inTurn = true;
    this.abortRequested = false;
    this.partial.clear();
    this.blocks.clear();
    this.lastText = '';
    this.pendingError = undefined;
    return this.announce();
  }

  /** Stop was pressed: the turn's end (result or throw) is `done aborted`. */
  requestAbort(): void {
    if (this.inTurn) this.abortRequested = true;
  }

  /** Ends a running turn from outside: the SDK threw, the process ended, or the abort timed out. */
  endTurn(how: { aborted: true } | { error: ClaudeTurnError }): AgentEvent[] {
    if (!this.inTurn) return [];
    const out = this.flush();
    this.inTurn = false;
    if ('aborted' in how || this.abortRequested) {
      out.push({ type: 'done', reason: 'aborted', text: this.lastText });
    } else {
      const err = this.pendingError ?? how.error;
      out.push(errorEvent(err.code ?? 'unknown', err.message));
    }
    return out;
  }

  map(m: ClaudeSdkMessage): AgentEvent[] {
    if (m.parent_tool_use_id) return [];
    switch (m.type) {
      case 'system':
        if (m.subtype === 'init') {
          if (typeof m.model === 'string') this.initModel = m.model;
          return this.announce();
        }
        return [];
      case 'stream_event':
        return this.inTurn ? this.streamEvent(m.event as Record<string, unknown> | undefined) : [];
      case 'assistant':
        return this.inTurn ? this.assistant(m) : [];
      case 'result':
        return this.result(m);
      default:
        return [];
    }
  }

  private announce(): AgentEvent[] {
    // Outside a turn nobody may listen yet: beginTurn announces.
    if (!this.inTurn) return [];
    const model = this.chosenModel ?? this.initModel;
    const key = model ?? '';
    if (this.announced === key || (!model && this.announced !== undefined)) return [];
    this.announced = key;
    return [{ type: 'session', sessionId: this.sessionId, resumed: this.resumed, ...(model ? { model } : {}) }];
  }

  private streamEvent(e: Record<string, unknown> | undefined): AgentEvent[] {
    if (!e) return [];
    switch (e.type) {
      case 'message_start': {
        const msg = e.message as { id?: unknown } | undefined;
        this.apiMessage = typeof msg?.id === 'string' ? msg.id : `m${++this.finals}`;
        this.blocks.clear();
        return [];
      }
      case 'content_block_start': {
        const index = num(e.index);
        const block = e.content_block as ContentBlock | undefined;
        if (block?.type === 'text') {
          const key = `${this.apiMessage}#${index}`;
          this.blocks.set(index, key);
          this.partial.set(key, block.text ?? '');
        } else if (block?.type === 'tool_use' && block.name) {
          return [{ type: 'status', text: `Claude is using ${block.name}…` }];
        }
        return [];
      }
      case 'content_block_delta': {
        const index = num(e.index);
        const delta = e.delta as { type?: string; text?: string; thinking?: string } | undefined;
        if (delta?.type === 'text_delta' && delta.text) {
          const key = this.blocks.get(index) ?? `${this.apiMessage}#${index}`;
          if (!this.blocks.has(index)) this.blocks.set(index, key);
          this.partial.set(key, (this.partial.get(key) ?? '') + delta.text);
          return [{ type: 'textDelta', messageId: key, text: delta.text }];
        }
        if (delta?.type === 'thinking_delta' && delta.thinking) {
          return [{ type: 'reasoningDelta', messageId: `${this.apiMessage}#${index}`, text: delta.thinking }];
        }
        return [];
      }
      default:
        return [];
    }
  }

  private assistant(m: ClaudeSdkMessage): AgentEvent[] {
    const message = (m.message ?? {}) as { id?: unknown; content?: unknown };
    const id = typeof message.id === 'string' ? message.id : undefined;
    const content = Array.isArray(message.content) ? (message.content as ContentBlock[]) : [];
    const text = content
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text!)
      .join('');
    if (typeof m.error === 'string') {
      this.pendingError = { code: errorCode(m.error), message: text.trim() || describeError(m.error) };
      if (id) for (const k of [...this.partial.keys()]) if (k.startsWith(`${id}#`)) this.partial.delete(k);
      return [];
    }
    const out: AgentEvent[] = [];
    for (const b of content) {
      if (b.type !== 'text' || typeof b.text !== 'string') continue;
      const key =
        (id && [...this.partial.keys()].find((k) => k.startsWith(`${id}#`))) || `${id ?? 'm'}#t${++this.finals}`;
      this.partial.delete(key);
      this.lastText = b.text;
      out.push({ type: 'message', messageId: key, text: b.text });
    }
    return out;
  }

  private result(m: ClaudeSdkMessage): AgentEvent[] {
    if (!this.inTurn) return [];
    const out = this.flush();
    const usage = (m.usage ?? {}) as { input_tokens?: unknown; output_tokens?: unknown };
    const cost = typeof m.total_cost_usd === 'number' ? m.total_cost_usd : undefined;
    if (cost !== undefined || typeof usage.input_tokens === 'number') {
      out.push({
        type: 'usage',
        ...(typeof usage.input_tokens === 'number' ? { inputTokens: usage.input_tokens } : {}),
        ...(typeof usage.output_tokens === 'number' ? { outputTokens: usage.output_tokens } : {}),
        ...(cost !== undefined ? { costUsd: cost } : {}),
      });
    }
    this.inTurn = false;
    if (this.abortRequested || m.terminal_reason === 'aborted_streaming') {
      out.push({ type: 'done', reason: 'aborted', text: this.lastText });
    } else if (m.subtype === 'error_max_turns') {
      out.push({ type: 'done', reason: 'maxTurns', text: this.lastText });
    } else if (m.is_error === true || (m.subtype !== undefined && m.subtype !== 'success')) {
      const status = typeof m.api_error_status === 'number' ? m.api_error_status : undefined;
      const errors = Array.isArray(m.errors) ? (m.errors as unknown[]).filter((x) => typeof x === 'string') : [];
      const err = this.pendingError ?? {
        code: statusCode(status),
        message:
          (errors[0] as string | undefined) ??
          (typeof m.result === 'string' && m.result.trim() ? m.result : undefined) ??
          `Claude Code ended the turn with an error${status ? ` (HTTP ${status})` : ''}.`,
      };
      out.push(errorEvent(err.code ?? statusCode(status), err.message));
    } else {
      out.push({ type: 'done', reason: 'completed', text: this.lastText });
    }
    return out;
  }

  /** Streamed text that never got its complete block becomes a `message`. */
  private flush(): AgentEvent[] {
    const out: AgentEvent[] = [];
    for (const [key, text] of this.partial) {
      if (!text) continue;
      this.lastText = text;
      out.push({ type: 'message', messageId: key, text });
    }
    this.partial.clear();
    return out;
  }
}

function num(v: unknown): number {
  return typeof v === 'number' ? v : 0;
}

/** SDKAssistantMessageError -> AgentErrorCode. */
export function errorCode(error: string): AgentErrorCode {
  switch (error) {
    case 'authentication_failed':
    case 'oauth_org_not_allowed':
    case 'account_on_hold':
    case 'verification_required':
      return 'auth';
    case 'billing_error':
      return 'billing';
    case 'rate_limit':
      return 'rateLimit';
    case 'model_not_found':
      return 'modelNotFound';
    case 'overloaded':
    case 'server_error':
      return 'network';
    default:
      return 'unknown';
  }
}

function statusCode(status: number | undefined): AgentErrorCode {
  if (status === 401 || status === 403) return 'auth';
  if (status === 402) return 'billing';
  if (status === 404) return 'modelNotFound';
  if (status === 429) return 'rateLimit';
  if (status !== undefined && status >= 500) return 'network';
  return 'unknown';
}

function describeError(error: string): string {
  return `Claude Code reported an error: ${error.replace(/_/g, ' ')}.`;
}

function errorEvent(code: AgentErrorCode, message: string): AgentEvent {
  const retryable = code === 'rateLimit' || code === 'network' || code === 'unknown';
  return { type: 'error', code, message, retryable };
}
