// Provider interface (S-05). The event union is the one proposed by the S-00
// spike in docs/provider-events.md, so the Copilot SDK, the Claude Agent SDK
// and vscode.lm all map onto it. No vscode import: providers that wrap vscode
// APIs (S-18) adapt to these plain types.

import type { PermissionFlagger } from '../core/agent/permissionBroker';

export type ProviderId = 'copilot' | 'claude-code' | 'echo';

export type ToolKind = 'read' | 'edit' | 'shell' | 'search' | 'web' | 'mcp' | 'other';
export type PermissionDecision = 'allow' | 'allowAlways' | 'deny';
/** A reasoning effort level sent to a provider; "default" is expressed as undefined (send nothing). */
export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const EFFORT_LEVELS: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];
/**
 * The chat's mode picker (src/providers/modes.ts): `default` asks before
 * tools as usual, `acceptEdits` approves file edits, `plan` researches and
 * proposes a plan without edits, `bypass` approves everything. Flagged
 * requests (vault leak) always ask.
 */
export type AgentMode = 'default' | 'acceptEdits' | 'plan' | 'bypass';
/** The answer to a `planApproval`: approve and continue in that mode, or keep planning. */
export type PlanDecision = 'approveAcceptEdits' | 'approveDefault' | 'keepPlanning';

export type AgentErrorCode = 'auth' | 'modelNotFound' | 'rateLimit' | 'billing' | 'network' | 'unknown';

export type AgentEvent =
  | { type: 'session'; sessionId: string; model?: string; resumed: boolean }
  | { type: 'turnStart'; turnId: string }
  | { type: 'textDelta'; messageId: string; text: string }
  | { type: 'reasoningDelta'; messageId: string; text: string }
  /** Final, authoritative text of one assistant message; replaces the streamed deltas. */
  | { type: 'message'; messageId: string; text: string }
  | { type: 'toolCall'; callId: string; tool: string; kind: ToolKind; title: string; input: unknown }
  /** Live shell output. */
  | { type: 'toolOutput'; callId: string; stream: 'stdout' | 'stderr'; text: string }
  | { type: 'toolResult'; callId: string; ok: boolean; output: string; error?: string; exitCode?: number }
  | {
      type: 'permission';
      requestId: string;
      callId?: string;
      kind: ToolKind;
      title: string;
      detail?: string;
      path?: string;
      command?: string;
      diff?: string;
      canAlwaysAllow: boolean;
      /** S-22/S-24: why this request must be approved individually ("Always" never covers it). */
      flag?: string;
    }
  /**
   * The answer to a `permission` event (`by: 'user'`), or a request a
   * session rule ("Always") approved without asking (`by: 'rule'`, no
   * `permission` event before it): then kind, title and path/command say
   * what was approved.
   */
  | {
      type: 'permissionResolved';
      requestId: string;
      decision: PermissionDecision;
      by: 'user' | 'rule';
      kind?: ToolKind;
      title?: string;
      path?: string;
      command?: string;
      /** A rule of this mode (not "Always") approved it. */
      mode?: AgentMode;
    }
  /**
   * Plan mode: the agent asks to leave plan mode with `plan` (markdown).
   * Answered with `AgentSession.respondPlan`; persisted as an assistant turn.
   */
  | { type: 'planApproval'; requestId: string; plan: string }
  /** The answer to a `planApproval`; on approval the session is already in the new mode. */
  | { type: 'planResolved'; requestId: string; decision: PlanDecision; feedback?: string }
  | {
      type: 'fileEdit';
      callId?: string;
      path: string;
      op: 'create' | 'edit' | 'delete';
      phase: 'proposed' | 'applied';
      before?: string;
      after?: string;
      diff?: string;
    }
  | { type: 'usage'; inputTokens?: number; outputTokens?: number; costUsd?: number; premiumRequests?: number }
  /**
   * How full the model's context window is (chat header meter). Latest value
   * wins; `categories` as the provider reports them (free space and buffer
   * rows included), zero-token rows left out. Not a transcript turn.
   */
  | { type: 'context'; usedTokens: number; limitTokens: number; categories?: ContextCategory[] }
  /** Transient, never persisted. */
  | { type: 'status'; text: string }
  /** A line for the transcript (S-19), e.g. "older turns were left out". Persisted as a `notice` turn. */
  | { type: 'notice'; level: 'info' | 'warning' | 'error'; text: string; code?: string }
  | { type: 'done'; reason: 'completed' | 'aborted' | 'maxTurns'; text?: string }
  | { type: 'error'; code: AgentErrorCode; message: string; retryable: boolean };

/** One row of a `context` event's breakdown. `id` is the provider's (e.g. `system_prompt`, `free_space`). */
export interface ContextCategory {
  id: string;
  name: string;
  tokens: number;
}

export type AgentEventType = AgentEvent['type'];

export interface Disposable {
  dispose(): void;
}

/** Same shape as `vscode.Event<T>`, so a vscode.EventEmitter's `event` fits too. */
export type EventSource<T> = (listener: (e: T) => void) => Disposable;

/**
 * A file attached to one message (S-25, core/context/attachments.ts).
 * `name` is what the transcript records (`@src/checkout.ts`,
 * `#ticket.md`); `text` is the ready-made block (path label + fenced
 * content) that goes into the request.
 */
export interface Attachment {
  name: string;
  text: string;
  /** Absolute path of the file read (for providers that attach by path). */
  path?: string;
}

/** In-memory status of a live session (S-18). S-21 builds the full status machine on it. */
export type SessionStatus = 'idle' | 'running' | 'error';

export interface AgentSession {
  readonly sessionId: string;
  /** `error` after a turn ended with an `error` event, until the next turn starts. */
  readonly status: SessionStatus;
  readonly events: EventSource<AgentEvent>;
  /**
   * Runs one turn. Resolves after its `done` or `error` event. S-25:
   * `attachments` are files the user mentioned (`@file`, `#context`), read
   * host-side; their text goes into this turn's request only.
   */
  send(prompt: string, attachments?: readonly Attachment[]): Promise<void>;
  /** Answers a `permission` event. */
  respond(requestId: string, decision: PermissionDecision, feedback?: string): void;
  /** Stops the running turn; the turn then ends with `done { reason: 'aborted' }`. */
  abort(): Promise<void>;
  dispose(): Promise<void>;
  /**
   * Optional (S-20): the next turn uses `model` (an id from `listModels`).
   * The provider then reports the model it really used with a `session`
   * event, so the transcript records it.
   */
  setModel?(model: string): void;
  /**
   * Optional: the reasoning effort from the next message on; undefined =
   * the provider's / model's default (nothing sent). Providers map a level
   * the model lacks to the closest one it has, or send nothing.
   */
  setEffort?(effort: EffortLevel | undefined): void;
  /**
   * Optional: the mode from now on (mid-turn too). Absent = no mode picker.
   * acceptEdits / bypass are PermissionBroker rules, never SDK modes, so
   * every request still passes the vault flaggers.
   */
  setMode?(mode: AgentMode): void;
  /** Optional: modes this session can't do, with the reason (tooltip). */
  readonly unsupportedModes?: Partial<Record<AgentMode, string>>;
  /** Optional: answers a `planApproval` event (`feedback` goes to the agent on keepPlanning). */
  respondPlan?(requestId: string, decision: PlanDecision, feedback?: string): void;
  /**
   * Optional (S-24): the session's permission broker, so the chat can add
   * flaggers (vault-leak check). Providers that ask through a
   * PermissionBroker expose it here.
   */
  readonly permissions?: { addFlagger(flagger: PermissionFlagger): Disposable };
  /**
   * Optional (S-36): the SDK's own session id, when it differs from
   * `sessionId` or the provider resumes by it. The chat stores it in the
   * session's front-matter (`providerSessionId`) and passes it back on resume.
   */
  readonly providerSessionId?: string;
}

/** One model a provider offers (S-20 model picker). */
export interface ModelInfo {
  /** Passed back as `StartSessionOptions.model` / `setModel`. */
  id: string;
  /** Display name. */
  label: string;
  /** Model family (e.g. `gpt-4o`); a project's `defaultModel` may name it instead of the id. */
  family?: string;
  /**
   * Reasoning effort levels the model accepts (provider's own names, e.g.
   * `low`, `medium`, `high`). `[]` = the model has none; undefined = unknown
   * (the provider decides).
   */
  efforts?: readonly string[];
}

/** One earlier message handed to a provider on resume (S-19), oldest first. */
export interface HistoryTurn {
  role: 'user' | 'assistant';
  text: string;
}

export interface StartSessionOptions {
  cwd: string;
  extraReadDirs: string[];
  systemContext: string;
  model?: string;
  /** Reasoning effort to start with; undefined = the provider's default. */
  effort?: EffortLevel;
  /** Mode to start in; undefined = `default`. */
  mode?: AgentMode;
  /**
   * Earlier turns from the saved transcript (resume, S-19). Providers that
   * keep no state of their own (vscode.lm) resend them; SDK providers that
   * resume by their own session id may ignore them.
   */
  history?: readonly HistoryTurn[];
  /** S-36: the SDK session to resume (front-matter `providerSessionId`); default: the session id. */
  providerSessionId?: string;
}

export interface AskOptions {
  model?: string;
  signal?: AbortSignal;
}

export interface AgentProvider {
  readonly id: ProviderId;
  readonly label: string;
  isAvailable(): Promise<boolean>;
  /** Resolves once the session id is known. */
  startSession(opts: StartSessionOptions): Promise<AgentSession>;
  resumeSession(sessionId: string, opts: StartSessionOptions): Promise<AgentSession>;
  /**
   * Optional one-shot request outside any session, answered as plain text
   * (S-19 auto-titles; S-26 wrap-up summaries). Throws when it can't answer.
   */
  ask?(prompt: string, opts?: AskOptions): Promise<string>;
  /** Optional (S-20): models to offer in the picker, default first. Empty or absent = no picker. */
  listModels?(): Promise<ModelInfo[]>;
  /** Optional: a hint about the model list for the settings page (e.g. "run `claude update`"). */
  modelsNote?(): string | undefined;
  /**
   * Optional (S-35): why the last `isAvailable()` said false, as a sentence
   * to show (it names the login command when signing in would help).
   */
  unavailableReason?(): string | undefined;
  /** Optional (S-35): stops what the provider runs in the background (the SDK runtime process). */
  dispose?(): Promise<void>;
}
