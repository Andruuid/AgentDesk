// Claude Code with Anthropic billing (S-37): `@anthropic-ai/claude-agent-sdk`
// 0.3.332 (exact pin), run against the user's own `claude` CLI.
//
// - The SDK's JS is bundled by esbuild into its own file
//   (`dist/claudeAgentSdk.js`, see esbuild.mjs) and loaded on the first
//   session, never at activation. The SDK's bundled CLI (the per-platform
//   `@anthropic-ai/claude-agent-sdk-<platform>` package) is never shipped:
//   the SDK is a devDependency and `pathToClaudeCodeExecutable` always
//   names the user's CLI.
// - Available = availability.ts: CLI found, >= MIN_CLAUDE_VERSION, logged
//   in (`claude auth status`, no model call). A good result is kept for 10
//   minutes, a bad one for 30 s; the reason is logged once per change and
//   given to the registry (`unavailableReason`).
// - Streaming-input mode (the prompt is an async queue): `interrupt()` is
//   the only way to stop a turn (S-00: `AbortController.abort()` let the
//   turn run on). After an interrupt or an error the SDK ends the query and
//   throws; the next message starts a new query that resumes the same
//   Claude session (`resume`). The first query presets the session id
//   (`sessionId`), so the id is known before anything runs; it is the
//   AgentDesk session id and the `providerSessionId`.
// - Tools (S-37 scope): `canUseTool` allows reads inside the session folder
//   and the context folders (`additionalDirectories`) and denies every
//   write, shell command, web request and MCP call, telling the model why.
//   Reads inside the cwd and read-only shell commands are allowed by the
//   CLI itself without asking (S-00 finding 4). Tool entries, prompts and
//   files touched are S-38. `settingSources: []`: the user's own allow
//   rules don't apply.
// - Stop / panel close / deactivation: interrupt, then `close()` (ends the
//   CLI process). The provider closes every live query on dispose, so no
//   `claude` process outlives the extension host.

import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import type * as SdkModule from '@anthropic-ai/claude-agent-sdk';
import type { Options, PermissionResult, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { PathPolicy } from '../../core/agent/pathPolicy';
import { promptWithAttachments } from '../../core/context/attachments';
import { Emitter } from '../emitter';
import type {
  AgentEvent,
  AgentProvider,
  AgentSession,
  Attachment,
  ModelInfo,
  PermissionDecision,
  SessionStatus,
  StartSessionOptions,
} from '../types';
import { checkClaudeCli, type AvailabilityDeps, type ClaudeCliStatus } from './availability';
import { ClaudeEventMapper, type ClaudeSdkMessage } from './claudeEventMapper';

export type ClaudeSdk = Pick<typeof SdkModule, 'query'>;

const OK_TTL_MS = 10 * 60_000;
const BAD_TTL_MS = 30_000;
const ABORT_TIMEOUT_MS = 5000;
/** The model alias that means "Claude Code's default"; not passed to the SDK. */
export const DEFAULT_MODEL = 'default';

/** What the picker offers (S-00 `supportedModels()`); aliases, so the CLI resolves them. */
export const CLAUDE_MODELS: readonly ModelInfo[] = [
  { id: DEFAULT_MODEL, label: 'Default (Sonnet 5)' },
  { id: 'sonnet', label: 'Sonnet 5', family: 'claude-sonnet-5' },
  { id: 'opus', label: 'Opus 5', family: 'claude-opus-5' },
  { id: 'haiku', label: 'Haiku 4.5', family: 'claude-haiku-4-5' },
  { id: 'claude-fable-5-2[1m]', label: 'Fable 5.2 (1M context)', family: 'claude-fable-5-2' },
];

export interface ProviderLog {
  info(message: string): void;
  warn(message: string): void;
}

export interface ClaudeProviderOptions {
  log?: ProviderLog;
  /** Loads the SDK module (tests pass a fake). */
  load?: () => Promise<ClaudeSdk>;
  /** Checks the CLI (tests pass a fake). */
  check?: () => Promise<ClaudeCliStatus>;
  availability?: AvailabilityDeps;
  now?: () => number;
}

export class ClaudeCodeProvider implements AgentProvider {
  readonly id = 'claude-code' as const;
  readonly label = 'Claude Code (Anthropic)';
  private readonly load: () => Promise<ClaudeSdk>;
  private readonly check: () => Promise<ClaudeCliStatus>;
  private readonly now: () => number;
  private sdk: Promise<ClaudeSdk> | undefined;
  private status: { at: number; value: Promise<ClaudeCliStatus> } | undefined;
  private lastLogged: string | undefined;
  private readonly sessions = new Set<ClaudeCodeSession>();
  private disposed = false;

  constructor(private readonly o: ClaudeProviderOptions = {}) {
    this.load = o.load ?? loadSdk;
    this.check = o.check ?? (() => checkClaudeCli(o.availability));
    this.now = o.now ?? Date.now;
  }

  async isAvailable(): Promise<boolean> {
    if (this.disposed) return false;
    const s = await this.cli();
    return s.ok;
  }

  unavailableReason(): string | undefined {
    return this.lastReason;
  }

  private lastReason: string | undefined;

  /** The cached CLI check. */
  private async cli(): Promise<ClaudeCliStatus> {
    const t = this.now();
    if (this.status) {
      const v = await this.status.value;
      if (t - this.status.at < (v.ok ? OK_TTL_MS : BAD_TTL_MS)) return v;
    }
    const value = this.check().catch((err: unknown): ClaudeCliStatus => ({ ok: false, reason: errText(err) }));
    this.status = { at: t, value };
    const v = await value;
    const line = v.ok
      ? `Claude Code CLI ${v.version} at ${v.executable} (signed in).`
      : `Claude Code (Anthropic) is not available: ${v.reason}`;
    this.lastReason = v.ok ? undefined : `Claude Code (Anthropic) is not available: ${v.reason}`;
    if (line !== this.lastLogged) {
      this.lastLogged = line;
      if (v.ok) this.o.log?.info(line);
      else this.o.log?.warn(line);
    }
    return v;
  }

  /** Aliases (S-00): Claude Code resolves them; no CLI process is started to list them. */
  async listModels(): Promise<ModelInfo[]> {
    return CLAUDE_MODELS.map((m) => ({ ...m }));
  }

  startSession(opts: StartSessionOptions): Promise<AgentSession> {
    return this.open(opts, randomUUID(), false);
  }

  /** S-37: resumes the Claude session by id; S-38 adds the fallback for ids Claude doesn't know. */
  resumeSession(sessionId: string, opts: StartSessionOptions): Promise<AgentSession> {
    return this.open(opts, sessionId, true);
  }

  private async open(opts: StartSessionOptions, sessionId: string, resumed: boolean): Promise<AgentSession> {
    if (this.disposed) throw new Error('The Claude Code provider was shut down.');
    const cli = await this.cli();
    if (!cli.ok) throw new Error(cli.reason);
    this.sdk ??= this.load();
    this.sdk.catch(() => (this.sdk = undefined));
    const session = new ClaudeCodeSession({
      sessionId,
      providerSessionId: resumed ? (opts.providerSessionId ?? sessionId) : sessionId,
      exists: resumed,
      opts,
      executable: cli.executable,
      sdk: () => this.sdk!,
      log: this.o.log,
      onDispose: (s) => this.sessions.delete(s),
    });
    this.sessions.add(session);
    return session;
  }

  /** Deactivation: ends every live query (and so every `claude` process). */
  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.all([...this.sessions].map((s) => s.dispose()));
  }
}

interface SessionInit {
  sessionId: string;
  providerSessionId: string;
  /** The Claude session already exists on disk (resume it). */
  exists: boolean;
  opts: StartSessionOptions;
  executable: string;
  sdk: () => Promise<ClaudeSdk>;
  log?: ProviderLog;
  onDispose(s: ClaudeCodeSession): void;
}

/** The prompt stream of one query: user messages pushed by `send`, ended on close. */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private readonly items: SDKUserMessage[] = [];
  private wake: (() => void) | undefined;
  private ended = false;

  push(m: SDKUserMessage): void {
    this.items.push(m);
    this.wake?.();
  }

  end(): void {
    this.ended = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    for (;;) {
      const next = this.items.shift();
      if (next) {
        yield next;
        continue;
      }
      if (this.ended) return;
      await new Promise<void>((r) => (this.wake = r));
      this.wake = undefined;
    }
  }
}

interface Live {
  query: Query;
  input: InputQueue;
}

export class ClaudeCodeSession implements AgentSession {
  private readonly emitter = new Emitter<AgentEvent>();
  readonly events = this.emitter.event;
  readonly sessionId: string;
  /** The Claude session id (front-matter `providerSessionId`). */
  readonly providerSessionId: string;
  private readonly mapper: ClaudeEventMapper;
  private readonly policy: PathPolicy;
  private live: Live | undefined;
  private exists: boolean;
  private model: string | undefined;
  private modelChanged = false;
  private _status: SessionStatus = 'idle';
  private turn = 0;
  private turnEnd: (() => void) | undefined;
  private abortTimer: NodeJS.Timeout | undefined;
  private stderr: string[] = [];
  private disposed = false;

  constructor(private readonly s: SessionInit) {
    this.sessionId = s.sessionId;
    this.providerSessionId = s.providerSessionId;
    this.exists = s.exists;
    this.model = s.opts.model;
    this.mapper = new ClaudeEventMapper(s.sessionId, s.exists, s.opts.model);
    this.policy = new PathPolicy({ readRoots: [s.opts.cwd, ...s.opts.extraReadDirs], writeRoots: [s.opts.cwd] });
  }

  get status(): SessionStatus {
    return this._status;
  }

  async send(prompt: string, attachments?: readonly Attachment[]): Promise<void> {
    if (this.disposed) throw new Error('The session was closed.');
    if (this.mapper.turnRunning) throw new Error('A turn is already running.');
    const done = new Promise<void>((resolve) => (this.turnEnd = resolve));
    this._status = 'running';
    this.emitter.fire({ type: 'turnStart', turnId: `${this.sessionId}:${++this.turn}` });
    this.fireAll(this.mapper.beginTurn());
    try {
      const live = await this.ensureQuery();
      if (this.modelChanged) {
        this.modelChanged = false;
        await live.query.setModel(sdkModel(this.model));
      }
      live.input.push({
        type: 'user',
        message: { role: 'user', content: promptWithAttachments(prompt, attachments) },
        parent_tool_use_id: null,
      });
    } catch (err) {
      this.fireAll(this.mapper.endTurn({ error: { message: errText(err) } }));
    }
    return done;
  }

  setModel(model: string): void {
    if (model === this.model) return;
    this.model = model;
    this.mapper.setModel(model);
    // A live query switches before the next message; a new query starts with it.
    this.modelChanged = !!this.live;
  }

  /** S-38 answers permission prompts; S-37 asks none. */
  respond(_requestId: string, _decision: PermissionDecision): void {}

  async abort(): Promise<void> {
    if (!this.mapper.turnRunning) return;
    this.mapper.requestAbort();
    const live = this.live;
    if (live) {
      try {
        await live.query.interrupt();
      } catch {
        // The timer below ends the turn if Claude does not.
      }
    }
    clearTimeout(this.abortTimer);
    this.abortTimer = setTimeout(() => {
      // Claude did not end the turn: end the process too.
      this.closeQuery();
      this.fireAll(this.mapper.endTurn({ aborted: true }));
    }, ABORT_TIMEOUT_MS);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    clearTimeout(this.abortTimer);
    const live = this.live;
    if (live && this.mapper.turnRunning) {
      this.mapper.requestAbort();
      await Promise.race([live.query.interrupt().catch(() => undefined), delay(1000)]);
    }
    this.disposed = true;
    this.closeQuery();
    this.fireAll(this.mapper.endTurn({ aborted: true }));
    this.turnEnd?.();
    this.emitter.dispose();
    this.s.onDispose(this);
  }

  /** Ends the input and the CLI process of the live query. */
  private closeQuery(): void {
    const live = this.live;
    this.live = undefined;
    if (!live) return;
    live.input.end();
    try {
      live.query.close();
    } catch (err) {
      this.s.log?.warn(`Claude Code session ${this.sessionId}: closing the query failed: ${errText(err)}`);
    }
  }

  private async ensureQuery(): Promise<Live> {
    if (this.live) return this.live;
    const sdk = await this.s.sdk();
    if (this.disposed) throw new Error('The session was closed.');
    const input = new InputQueue();
    const query = sdk.query({ prompt: input, options: this.options() });
    const live = { query, input };
    this.live = live;
    void this.pump(live);
    return live;
  }

  private options(): Options {
    const { opts } = this.s;
    const model = sdkModel(this.model);
    this.stderr = [];
    return {
      cwd: opts.cwd,
      additionalDirectories: [...opts.extraReadDirs],
      pathToClaudeCodeExecutable: this.s.executable,
      ...(model ? { model } : {}),
      ...(this.exists ? { resume: this.providerSessionId } : { sessionId: this.providerSessionId }),
      includePartialMessages: true,
      permissionMode: 'default',
      settingSources: [],
      mcpServersDelivery: 'argv',
      systemPrompt: { type: 'preset', preset: 'claude_code', append: systemText(opts) },
      canUseTool: (toolName, input) => this.canUseTool(toolName, input),
      env: {
        ...process.env,
        CLAUDE_AGENT_SDK_CLIENT_APP: 'agentdesk',
        DISABLE_TELEMETRY: '1',
        DISABLE_ERROR_REPORTING: '1',
      },
      stderr: (data) => {
        this.stderr.push(data);
        if (this.stderr.length > 20) this.stderr.shift();
      },
    };
  }

  async canUseTool(toolName: string, input: Record<string, unknown>): Promise<PermissionResult> {
    return decideClaudeTool(toolName, input, this.policy);
  }

  private async pump(live: Live): Promise<void> {
    try {
      for await (const msg of live.query) {
        if (this.live !== live || this.disposed) break;
        this.onMessage(msg);
      }
      if (this.live === live) this.fireAll(this.mapper.endTurn({ error: { message: this.exitText('ended') } }));
    } catch (err) {
      if (this.live === live && !this.disposed) {
        const tail = this.stderr.join('').trim().split(/\r?\n/).slice(-3).join(' ');
        this.s.log?.warn(
          `Claude Code session ${this.sessionId}: query ended: ${errText(err)}${tail ? ` (${tail})` : ''}`,
        );
        this.fireAll(this.mapper.endTurn({ error: { message: errText(err) } }));
      }
    } finally {
      // The query is over (interrupt, error, process exit): the next message starts a new one that resumes.
      if (this.live === live) this.closeQuery();
    }
  }

  private onMessage(msg: SDKMessage): void {
    const m = msg as unknown as ClaudeSdkMessage;
    if (m.type === 'system' && m.subtype === 'init') {
      this.exists = true;
      this.s.log?.info(
        `Claude Code session ${this.sessionId}: ${String(m.model)} via CLI ${String(m.claude_code_version)}.`,
      );
    }
    const events = this.mapper.map(m);
    // After an interrupt or an error result the SDK throws and the query is
    // over: close it now, so a message sent meanwhile starts a new query.
    if (events.some((e) => e.type === 'error' || (e.type === 'done' && e.reason === 'aborted'))) this.closeQuery();
    this.fireAll(events);
  }

  private exitText(what: string): string {
    const tail = this.stderr.join('').trim().split(/\r?\n/).slice(-1)[0];
    return `Claude Code ${what} before the reply was complete${tail ? `: ${tail}` : '.'}`;
  }

  private fireAll(events: readonly AgentEvent[]): void {
    for (const e of events) {
      if (e.type === 'done' || e.type === 'error') {
        clearTimeout(this.abortTimer);
        this._status = e.type === 'error' ? 'error' : 'idle';
      }
      if (!this.disposed || e.type === 'done' || e.type === 'error') this.emitter.fire(e);
      if (e.type === 'done' || e.type === 'error') {
        const end = this.turnEnd;
        this.turnEnd = undefined;
        end?.();
      }
    }
  }
}

const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']);

/**
 * S-37 tool rule: reads inside the session folder or the context folders
 * are allowed, everything else is denied (S-38 brings the inline prompts).
 */
export async function decideClaudeTool(
  toolName: string,
  input: Record<string, unknown>,
  policy: PathPolicy,
): Promise<PermissionResult> {
  if (READ_TOOLS.has(toolName)) {
    const p = [input.file_path, input.path, input.notebook_path].find((v): v is string => typeof v === 'string');
    const decision = await policy.resolve(p ?? policy.cwd, 'read');
    if (decision.ok) return { behavior: 'allow', updatedInput: input };
    return { behavior: 'deny', message: `AgentDesk ${decision.reason}.` };
  }
  return {
    behavior: 'deny',
    message: `AgentDesk does not allow ${toolName} in Claude Code sessions yet: only reading files in the session folder and the context folders is allowed. Describe the change instead, and the user can apply it.`,
  };
}

function sdkModel(model: string | undefined): string | undefined {
  return model && model !== DEFAULT_MODEL ? model : undefined;
}

function systemText(opts: StartSessionOptions): string {
  const extra = opts.extraReadDirs.length
    ? ` You may also read the work item's context folders: ${opts.extraReadDirs.join(', ')}.`
    : '';
  return [
    opts.systemContext.trim(),
    `You are running inside AgentDesk. The session folder is ${opts.cwd}.${extra} In this version you can only read files there; file edits, shell commands and web requests are denied, so describe changes instead.`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** The SDK's JS, bundled by esbuild into dist/claudeAgentSdk.js (next to extension.js). */
async function loadSdk(): Promise<ClaudeSdk> {
  // A computed path, so esbuild leaves this require alone.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(path.join(__dirname, 'claudeAgentSdk.js')) as ClaudeSdk;
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
