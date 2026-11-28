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
// Assistant and tool events outside a turn are dropped.
//
// S-36, tools and file edits:
// - `tool.execution_start` -> `toolCall`. The kind comes from the event's
//   shape, not the tool name (S-00 finding 5): `shellToolInfo` = shell, an
//   MCP server = mcp, a permission request seen for the call = its kind;
//   only then a small table of the built-in names (`view`, `apply_patch`...),
//   then `readOnly` = read, else other.
// - `tool.shell_output` -> `toolOutput`; `tool.execution_complete` ->
//   `toolResult` (full `detailedContent`, exit code).
// - File edits: an approved write permission request carries the planned
//   before/after per file (`noteProposed`). `tool.execution_complete`
//   reports what was really written (`fileEdits [{path, kind}]`, an
//   experimental field): each becomes `fileEdit { phase: 'applied' }`,
//   with the planned before-content when the request had it (pre-edit
//   snapshot) and without it otherwise (files touched then diffs against
//   `git HEAD`). A successful call that reports no `fileEdits` falls back
//   to its approved plan.

import * as path from 'node:path';
import { pathKey } from '../../core/vault/sessionRepo';
import type { AgentErrorCode, AgentEvent, ToolKind } from '../types';
import type { ProposedFile } from './permissionPolicy';

/** The part of an SDK `SessionEvent` the mapper reads. */
export interface SdkEvent {
  type: string;
  data?: unknown;
  ephemeral?: boolean;
  /** Set on a sub-agent's events. */
  agentId?: string;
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
  /** S-36: approved write plans by tool call id. */
  private readonly proposed = new Map<string, ProposedFile[]>();
  /** S-36: request kinds seen in permission requests, by tool call id. */
  private readonly requestKinds = new Map<string, ToolKind>();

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

  /** S-36: the kind of a permission request for `callId` (it may come before or after the call's start). */
  noteRequestKind(callId: string | undefined, kind: ToolKind): void {
    if (callId) this.requestKinds.set(callId, kind);
  }

  /** S-36: an approved write's planned files, reported as applied when the call completes. */
  noteProposed(callId: string | undefined, files: readonly ProposedFile[]): void {
    if (!callId || !files.length) return;
    this.proposed.set(callId, [...(this.proposed.get(callId) ?? []), ...files]);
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
    if (!this.inTurn && (e.type.startsWith('assistant.') || e.type.startsWith('tool.'))) return [];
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
      case 'tool.execution_start': {
        const callId = str(d.toolCallId);
        if (!callId) return [];
        const tool = str(d.toolName) ?? 'tool';
        const kind = this.kindOf(callId, tool, d);
        const title = str(d.toolTitle) || titleOf(tool, kind, d.arguments);
        return [{ type: 'toolCall', callId, tool, kind, title, input: d.arguments ?? {} }];
      }
      case 'tool.shell_output': {
        const callId = str(d.toolCallId);
        const text = str(d.text);
        if (!callId || !text) return [];
        return [{ type: 'toolOutput', callId, stream: d.stream === 'stderr' ? 'stderr' : 'stdout', text }];
      }
      case 'tool.execution_complete':
        return this.toolComplete(d);
      case 'session.warning': {
        const text = str(d.message);
        return text ? [{ type: 'notice', level: 'warning', code: str(d.warningType), text }] : [];
      }
      case 'session.error':
        return this.endTurn({ error: d as SdkErrorData });
      case 'session.usage_info': {
        // A sub-agent's window is not the session's.
        if (e.agentId) return [];
        const c = contextFromUsageInfo(d);
        return c ? [c] : [];
      }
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

  private kindOf(callId: string, tool: string, d: Record<string, unknown>): ToolKind {
    if (d.shellToolInfo && typeof d.shellToolInfo === 'object') return 'shell';
    if (str(d.mcpServerName) || str(d.mcpToolName)) return 'mcp';
    const asked = this.requestKinds.get(callId);
    if (asked && asked !== 'other') return asked;
    const known = BUILT_IN_KINDS[tool.toLowerCase()];
    if (known) return known;
    return d.readOnly === true ? 'read' : 'other';
  }

  private toolComplete(d: Record<string, unknown>): AgentEvent[] {
    const callId = str(d.toolCallId);
    if (!callId) return [];
    const ok = d.success === true;
    const result = (d.result ?? {}) as Record<string, unknown>;
    const error = (d.error ?? {}) as Record<string, unknown>;
    const exitCode = (d.shellExecution as { exitCode?: unknown } | undefined)?.exitCode;
    const output = str(result.detailedContent) ?? str(result.content) ?? '';
    const out: AgentEvent[] = [
      {
        type: 'toolResult',
        callId,
        ok,
        output,
        ...(!ok ? { error: str(error.message) ?? 'The tool failed.' } : {}),
        ...(typeof exitCode === 'number' ? { exitCode } : {}),
      },
    ];
    const plan = this.proposed.get(callId) ?? [];
    this.proposed.delete(callId);
    this.requestKinds.delete(callId);
    const planned = new Map(plan.map((f) => [pathKey(f.path), f]));
    const reported = Array.isArray(d.fileEdits) ? (d.fileEdits as unknown[]) : [];
    const edits: { path: string; op: 'create' | 'edit' | 'delete' }[] = [];
    for (const r of reported) {
      const x = r as { path?: unknown; kind?: unknown };
      const p = str(x.path);
      if (!p || !path.isAbsolute(p)) continue;
      edits.push({ path: p, op: x.kind === 'create' ? 'create' : x.kind === 'delete' ? 'delete' : 'edit' });
    }
    if (!reported.length && ok) {
      for (const f of plan) {
        edits.push({ path: f.path, op: f.before === undefined ? 'create' : f.after === undefined ? 'delete' : 'edit' });
      }
    }
    // The tool's own diff, when it is about a single file whose before-content is unknown.
    const toolDiff = edits.length === 1 && looksLikeDiff(output) ? output : undefined;
    for (const e of edits) {
      const f = planned.get(pathKey(e.path));
      const before = e.op === 'create' ? undefined : f?.before;
      const after = e.op === 'delete' ? undefined : f?.after;
      const unknown = before === undefined && e.op !== 'create';
      out.push({
        type: 'fileEdit',
        callId,
        path: e.path,
        op: e.op,
        phase: 'applied',
        ...(before !== undefined ? { before } : {}),
        ...(after !== undefined ? { after } : {}),
        // Without the before-content a diff can't be built here: the tool's own, or none.
        ...(unknown ? { diff: toolDiff ?? '' } : {}),
      });
    }
    return out;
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

/** Fallback kinds of the runtime's built-in tools (seen: view, glob, apply_patch, powershell). */
const BUILT_IN_KINDS: Record<string, ToolKind> = {
  view: 'read',
  read_file: 'read',
  glob: 'search',
  grep: 'search',
  rg: 'search',
  search: 'search',
  apply_patch: 'edit',
  edit: 'edit',
  create: 'edit',
  str_replace_editor: 'edit',
  write_file: 'edit',
  web_fetch: 'web',
  fetch: 'web',
};

function titleOf(tool: string, kind: ToolKind, args: unknown): string {
  const a = (args ?? {}) as Record<string, unknown>;
  if (kind === 'shell') return str(a.description) || str(a.command) || `Run ${tool}`;
  const target = str(a.path) ?? str(a.file_path) ?? str(a.pattern) ?? str(a.url);
  return target ? `${tool} ${target}` : tool;
}

function looksLikeDiff(text: string): boolean {
  return /^(diff |--- |\*\*\* Begin Patch)/m.test(text) && /^(@@|\*\*\* (Update|Add|Delete) File)/m.test(text);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

// ---------------------------------------------------------------- context window (chat header meter)

function tokens(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function contextEvent(
  used: number | undefined,
  limit: number | undefined,
  rows: readonly [id: string, name: string, tokens: unknown][],
): AgentEvent | undefined {
  if (used === undefined || !limit) return undefined;
  const categories = rows.flatMap(([id, name, t]) => {
    const n = tokens(t);
    return n ? [{ id, name, tokens: n }] : [];
  });
  return { type: 'context', usedTokens: used, limitTokens: limit, ...(categories.length ? { categories } : {}) };
}

/** `session.usage_info` (UsageInfoData) → `context`; free space = limit − current. */
export function contextFromUsageInfo(d: Record<string, unknown>): AgentEvent | undefined {
  const used = tokens(d.currentTokens);
  const limit = tokens(d.tokenLimit);
  return contextEvent(used, limit, [
    ['systemPrompt', 'System prompt', d.systemTokens],
    ['systemTools', 'System tools', d.toolDefinitionsTokens],
    ['messages', 'Messages', d.conversationTokens],
    ['freeSpace', 'Free space', used !== undefined && limit ? Math.max(0, limit - used) : undefined],
  ]);
}

/** The part of `SessionContextAttribution` (rpc.metadata.getContextAttribution, experimental) read here. */
export interface SdkContextAttribution {
  totalTokens?: unknown;
  limit?: unknown;
  categories?: Record<string, unknown>;
}

/** `metadata.getContextAttribution().contextAttribution` → `context`, with its seven buckets. */
export function contextFromAttribution(a: SdkContextAttribution | null | undefined): AgentEvent | undefined {
  const c = a?.categories ?? {};
  return contextEvent(tokens(a?.totalTokens), tokens(a?.limit), [
    ['systemPrompt', 'System prompt', c.systemPrompt],
    ['customInstructions', 'Custom instructions', c.customInstructions],
    ['systemTools', 'System tools', c.systemTools],
    ['mcpTools', 'MCP tools', c.mcpTools],
    ['messages', 'Messages', c.messages],
    ['freeSpace', 'Free space', c.freeSpace],
    ['buffer', 'Buffer', c.buffer],
  ]);
}
