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
// - S-38, tools: `canUseTool` goes through claudePermissionPolicy.ts and
//   the session's PermissionBroker (`permissions`, so the chat adds the
//   vault flagger): reads inside the session folder and the context folders
//   (`additionalDirectories`) are allowed by rule, edits / shell / web / MCP
//   ask inline and the callback awaits the answer. "Always" is AgentDesk's
//   own per-kind session rule, never a Claude permission update. Stop and
//   dispose deny pending prompts. Reads inside the cwd and read-only shell
//   commands are allowed by the CLI itself without asking (S-00 finding 4);
//   S-24's per-turn git check covers shell writes. `settingSources: []`:
//   the user's own allow rules don't apply.
// - S-38, tool entries and files touched come from the event mapper; an
//   approved edit's pre-edit snapshot is handed to it.
// - S-38, resume (claudeResume.ts): `getSessionInfo` says whether Claude
//   knows the session in this cwd; if not (or the CLI then says "no
//   conversation found"), a new Claude session gets the saved transcript as
//   context, with a notice, and its id becomes `providerSessionId`; a
//   session whose cwd changed gets a warning.
// - Models (claudeModels.ts): the CLI's `supportedModels()` (no model call,
//   probed once per executable + version on the first `listModels`, then
//   the query is closed; never at activation) plus the current models
//   by id; the built-in list if the probe fails. A session maps the chosen
//   effort to the model's levels (`ModelInfo.efforts`).
// - Modes (providers/modes.ts): acceptEdits / bypass are PermissionBroker
//   rules; the SDK stays at `permissionMode: 'default'` so `canUseTool` (and
//   the vault flaggers) always run. Plan mode is the SDK's `plan`: in the
//   options of a new query, `setPermissionMode` on a live one (checked again
//   before each message; a refused switch recreates the query, which
//   resumes). The model leaves plan mode with `ExitPlanMode` (via
//   `canUseTool`, plan text in `input.plan`, else the file named by
//   `planFilePath` / `filePath`): a `planApproval` (PlanGate) the chat's
//   plan card answers. Approved: allowed with `setMode default`, then the
//   session's mode (acceptEdits / default) applies; kept planning: denied
//   with the user's feedback.
// - Stop / panel close / deactivation: interrupt, then `close()` (ends the
//   CLI process). The provider closes every live query on dispose, so no
//   `claude` process outlives the extension host.

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type * as SdkModule from '@anthropic-ai/claude-agent-sdk';
import type { Options, PermissionResult, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { PathPolicy } from '../../core/agent/pathPolicy';
import { PermissionBroker } from '../../core/agent/permissionBroker';
import { PlanGate } from '../../core/agent/planGate';
import { promptWithAttachments } from '../../core/context/attachments';
import { isEffortLevel, mapEffort } from '../effort';
import { Emitter } from '../emitter';
import { KEEP_PLANNING_MESSAGE, modeAfterPlan, modeRuleKinds } from '../modes';
import type {
  AgentEvent,
  AgentMode,
  AgentProvider,
  AgentSession,
  Attachment,
  EffortLevel,
  HistoryTurn,
  ModelInfo,
  PermissionDecision,
  PlanDecision,
  SessionStatus,
  StartSessionOptions,
} from '../types';
import { CLAUDE_QUIET_ENV, checkClaudeCli, type AvailabilityDeps, type ClaudeCliStatus } from './availability';
import { ClaudeEventMapper, contextFromResult, contextFromUsage, type ClaudeSdkMessage } from './claudeEventMapper';
import {
  ClaudeModelCatalog,
  DEFAULT_MODEL,
  fallbackModels,
  outdatedAliasHint,
  type ClaudeModelList,
  type CliModelEntry,
} from './claudeModels';
import { decideClaudeTool } from './claudePermissionPolicy';

export { CLAUDE_FALLBACK_MODELS, DEFAULT_MODEL, KNOWN_CLAUDE_MODELS } from './claudeModels';
import { isUnknownSession, planResume, REPLAYED_NOTICE, type GetSessionInfo, type ResumeNotice } from './claudeResume';

/** `query` always; `getSessionInfo` (S-38 resume check) when the bundle has it. */
export type ClaudeSdk = Pick<typeof SdkModule, 'query'> & { getSessionInfo?: GetSessionInfo };

/** The third argument of `canUseTool`, as far as AgentDesk reads it. */
export interface CanUseToolOptions {
  signal?: AbortSignal;
  toolUseID?: string;
  blockedPath?: string;
  decisionReason?: string;
  suppressAlwaysAllowRule?: boolean;
}

const OK_TTL_MS = 10 * 60_000;
const BAD_TTL_MS = 30_000;
const ABORT_TIMEOUT_MS = 5000;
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
  /** Model list probe timeout (tests). */
  modelProbeTimeoutMs?: number;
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
  private readonly catalog: ClaudeModelCatalog;
  /** The last model list handed out (effort levels per model for the sessions). */
  private lastModels: ClaudeModelList | undefined;
  /** Running model list probes (closed on dispose). */
  private readonly probes = new Set<Query>();
  private disposed = false;

  constructor(private readonly o: ClaudeProviderOptions = {}) {
    this.load = o.load ?? loadSdk;
    this.check = o.check ?? (() => checkClaudeCli(o.availability));
    this.now = o.now ?? Date.now;
    this.catalog = new ClaudeModelCatalog({
      probe: (exe, ms) => this.probeModels(exe, ms),
      ...(o.log ? { log: o.log } : {}),
      now: this.now,
      ...(o.modelProbeTimeoutMs ? { timeoutMs: o.modelProbeTimeoutMs } : {}),
    });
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

  private async models(cli: Extract<ClaudeCliStatus, { ok: true }>): Promise<ClaudeModelList> {
    const list = await this.catalog.get(cli.executable, cli.version);
    this.lastModels = list;
    return list;
  }

  /**
   * The CLI's own list (`supportedModels()`, no model call) plus the current
   * models by id (claudeModels.ts); the built-in list when the CLI is not
   * usable or the probe failed.
   */
  async listModels(): Promise<ModelInfo[]> {
    const cli = await this.cli();
    const list = cli.ok && !this.disposed ? await this.models(cli) : undefined;
    return (list?.models ?? fallbackModels()).map((m) => ({ ...m }));
  }

  /** Settings page: a hint when the CLI's aliases map to older models. */
  modelsNote(): string | undefined {
    const l = this.lastModels;
    return l?.aliasesOutdated ? outdatedAliasHint(l.version) : undefined;
  }

  /** `supportedModels()` on a query that never sends a message; closed afterwards (ends the CLI process). */
  private async probeModels(executable: string, timeoutMs: number): Promise<readonly CliModelEntry[]> {
    if (this.disposed) throw new Error('the provider was shut down');
    this.sdk ??= this.load();
    this.sdk.catch(() => (this.sdk = undefined));
    const sdk = await this.sdk;
    if (this.disposed) throw new Error('the provider was shut down');
    const input = new InputQueue();
    const query = sdk.query({
      prompt: input,
      options: {
        pathToClaudeCodeExecutable: executable,
        settingSources: [],
        env: { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: 'agentdesk', ...CLAUDE_QUIET_ENV },
        stderr: () => undefined,
      },
    });
    this.probes.add(query);
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        query.supportedModels() as Promise<readonly CliModelEntry[]>,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      input.end();
      this.probes.delete(query);
      try {
        query.close();
      } catch {
        // Already ended.
      }
    }
  }

  /** Effort levels of `model` (undefined = Claude Code's default) from the last list; undefined = unknown. */
  private effortsFor(model: string | undefined): readonly string[] | undefined {
    const id = (model ?? DEFAULT_MODEL).toLowerCase();
    return this.lastModels?.models.find((m) => m.id.toLowerCase() === id)?.efforts;
  }

  startSession(opts: StartSessionOptions): Promise<AgentSession> {
    return this.open(opts, randomUUID(), false);
  }

  /** Resumes the Claude session (`providerSessionId`, else the id); replays the transcript when Claude doesn't know it (S-38). */
  resumeSession(sessionId: string, opts: StartSessionOptions): Promise<AgentSession> {
    return this.open(opts, sessionId, true);
  }

  private async open(opts: StartSessionOptions, sessionId: string, resumed: boolean): Promise<AgentSession> {
    if (this.disposed) throw new Error('The Claude Code provider was shut down.');
    const cli = await this.cli();
    if (!cli.ok) throw new Error(cli.reason);
    this.sdk ??= this.load();
    this.sdk.catch(() => (this.sdk = undefined));
    let providerSessionId = resumed ? (opts.providerSessionId ?? sessionId) : sessionId;
    let exists = resumed;
    let replay: readonly HistoryTurn[] | undefined;
    let notices: ResumeNotice[] = [];
    if (resumed) {
      const sdk = await this.sdk;
      const plan = await planResume(
        providerSessionId,
        opts.cwd,
        opts.history,
        sdk.getSessionInfo?.bind(sdk),
        randomUUID,
      );
      if (plan.mode === 'fresh') {
        this.o.log?.info(
          `Claude Code has no session ${providerSessionId} in ${opts.cwd}; starting ${plan.providerSessionId}${plan.history ? ' with the saved turns' : ''}.`,
        );
      }
      providerSessionId = plan.providerSessionId;
      exists = plan.mode === 'resume';
      replay = plan.history;
      notices = plan.notices;
    }
    const session = new ClaudeCodeSession({
      sessionId,
      providerSessionId,
      exists,
      resumed,
      ...(replay ? { replay } : {}),
      notices,
      opts,
      executable: cli.executable,
      sdk: () => this.sdk!,
      efforts: (model) => this.effortsFor(model),
      log: this.o.log,
      onDispose: (s) => this.sessions.delete(s),
    });
    this.sessions.add(session);
    return session;
  }

  /** Deactivation: ends every live query (and so every `claude` process). */
  async dispose(): Promise<void> {
    this.disposed = true;
    for (const q of this.probes) {
      try {
        q.close();
      } catch {
        // Already ended.
      }
    }
    this.probes.clear();
    await Promise.all([...this.sessions].map((s) => s.dispose()));
  }
}

interface SessionInit {
  sessionId: string;
  providerSessionId: string;
  /** The Claude session already exists on disk (resume it). */
  exists: boolean;
  /** The AgentDesk session was reopened (the `session` event says `resumed`). */
  resumed: boolean;
  /** Saved turns for a fresh Claude session (S-38 replay). */
  replay?: readonly HistoryTurn[];
  /** Shown at the start of the first turn (S-38: replay, changed cwd). */
  notices: readonly ResumeNotice[];
  opts: StartSessionOptions;
  executable: string;
  sdk: () => Promise<ClaudeSdk>;
  /** The model's effort levels (undefined = unknown: the effort is sent as is). */
  efforts?(model: string | undefined): readonly string[] | undefined;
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
  /** The query resumes an existing Claude session. */
  resuming: boolean;
  /** `system/init` arrived (Claude accepted the session). */
  started: boolean;
  /** The SDK permission mode the query is in; undefined = unknown (after a plan approval). */
  sdkMode: SdkMode | undefined;
}

/** The only SDK permission modes AgentDesk uses (see providers/modes.ts). */
type SdkMode = 'default' | 'plan';

function sdkModeOf(mode: AgentMode): SdkMode {
  return mode === 'plan' ? 'plan' : 'default';
}

export class ClaudeCodeSession implements AgentSession {
  private readonly emitter = new Emitter<AgentEvent>();
  readonly events = this.emitter.event;
  readonly sessionId: string;
  /** S-38: permission prompts of this session (the chat adds the vault flagger). */
  readonly permissions: PermissionBroker;
  /** Plan mode: `ExitPlanMode` requests waiting for the plan card. */
  private readonly plans: PlanGate;
  private mode: AgentMode;
  private _providerSessionId: string;
  private readonly mapper: ClaudeEventMapper;
  private readonly policy: PathPolicy;
  private live: Live | undefined;
  private exists: boolean;
  private replay: readonly HistoryTurn[] | undefined;
  private notices: ResumeNotice[];
  /** The message of the running turn (resent once after an unknown-session fallback). */
  private lastMessage: SDKUserMessage | undefined;
  private fellBack = false;
  private model: string | undefined;
  /** The model the live query runs with. */
  private queryModel: string | undefined;
  private modelChanged = false;
  /** Reasoning effort (SDK `effort`); undefined = Claude Code's default. */
  private effort: EffortLevel | undefined;
  private effortChanged = false;
  private _status: SessionStatus = 'idle';
  private turn = 0;
  private ruled = 0;
  private turnEnd: (() => void) | undefined;
  private abortTimer: NodeJS.Timeout | undefined;
  private stderr: string[] = [];
  private disposed = false;
  /** The model `system/init` reported (key into a result's `modelUsage`). */
  private initModel: string | undefined;

  constructor(private readonly s: SessionInit) {
    this.sessionId = s.sessionId;
    this._providerSessionId = s.providerSessionId;
    this.exists = s.exists;
    this.replay = s.replay;
    this.notices = [...s.notices];
    this.model = s.opts.model;
    this.effort = s.opts.effort;
    this.mapper = new ClaudeEventMapper(s.sessionId, s.resumed, s.opts.model);
    this.policy = new PathPolicy({ readRoots: [s.opts.cwd, ...s.opts.extraReadDirs], writeRoots: [s.opts.cwd] });
    this.permissions = new PermissionBroker({
      emit: (e) => {
        if (!this.disposed) this.emitter.fire(e);
      },
      idPrefix: s.sessionId,
    });
    this.mode = s.opts.mode ?? 'default';
    this.permissions.setModeRules(modeRuleKinds(this.mode), this.mode);
    this.plans = new PlanGate({
      emit: (e) => {
        if (!this.disposed) this.emitter.fire(e);
      },
      idPrefix: s.sessionId,
      onAnswer: (a) => {
        const next = modeAfterPlan(a.decision);
        // The SDK side follows once Claude has the answer (exitPlanMode).
        if (next) this.applyMode(next);
      },
    });
  }

  /** The Claude session id (front-matter `providerSessionId`); changes once if a replay starts a new one. */
  get providerSessionId(): string {
    return this._providerSessionId;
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
    for (const n of this.notices.splice(0)) this.emitter.fire({ type: 'notice', ...n });
    this.fireAll(this.mapper.beginTurn());
    try {
      const message: SDKUserMessage = {
        type: 'user',
        message: { role: 'user', content: promptWithAttachments(prompt, attachments) },
        parent_tool_use_id: null,
      };
      this.lastMessage = message;
      await this.push(message);
    } catch (err) {
      this.fireAll(this.mapper.endTurn({ error: { message: errText(err) } }));
    }
    return done;
  }

  private async push(message: SDKUserMessage): Promise<void> {
    let live = await this.ensureQuery();
    if (this.effortChanged) {
      this.effortChanged = false;
      try {
        // The flag-settings layer; null = the model's default effort.
        await live.query.applyFlagSettings({ effortLevel: this.sentEffort() ?? null });
      } catch (err) {
        // Not applied live: a new query resumes the session with the `effort` option.
        this.s.log?.warn(`Claude Code session ${this.sessionId}: changing the effort live failed: ${errText(err)}`);
        this.closeQuery();
        this.modelChanged = false;
        live = await this.ensureQuery();
      }
    }
    live = await this.syncMode(live);
    if (this.modelChanged) {
      this.modelChanged = false;
      const before = this.sentEffortFor(this.queryModel);
      await live.query.setModel(sdkModel(this.model));
      this.queryModel = this.model;
      // The new model may lack the chosen level: send its closest one.
      if (this.effort && this.sentEffort() !== before) {
        await live.query
          .applyFlagSettings({ effortLevel: this.sentEffort() ?? null })
          .catch((err: unknown) =>
            this.s.log?.warn(`Claude Code session ${this.sessionId}: changing the effort live failed: ${errText(err)}`),
          );
      }
    }
    live.input.push(message);
  }

  /** The effort level sent: the chosen one mapped to the model's levels (ModelInfo.efforts), when known. */
  private sentEffort(): EffortLevel | undefined {
    return this.sentEffortFor(this.model);
  }

  private sentEffortFor(model: string | undefined): EffortLevel | undefined {
    const levels = this.s.efforts?.(model);
    const sent = levels ? mapEffort(this.effort, levels) : this.effort;
    return isEffortLevel(sent) ? sent : undefined;
  }

  setModel(model: string): void {
    if (model === this.model) return;
    this.model = model;
    this.mapper.setModel(model);
    // A live query switches before the next message; a new query starts with it.
    this.modelChanged = !!this.live;
  }

  setEffort(effort: EffortLevel | undefined): void {
    if (effort === this.effort) return;
    this.effort = effort;
    // A live query switches before the next message; a new query starts with it.
    this.effortChanged = !!this.live;
  }

  respond(requestId: string, decision: PermissionDecision): void {
    this.permissions.respond(requestId, decision);
  }

  setMode(mode: AgentMode): void {
    if (mode === this.mode) return;
    this.applyMode(mode);
    // While a plan waits for its answer, the SDK switches after it (exitPlanMode).
    if (!this.plans.pendingIds.length) void this.switchLive();
  }

  respondPlan(requestId: string, decision: PlanDecision, feedback?: string): void {
    this.plans.respond(requestId, decision, feedback);
  }

  private applyMode(mode: AgentMode): void {
    this.mode = mode;
    this.permissions.setModeRules(modeRuleKinds(mode), mode);
  }

  /** Mid-turn switch of the live query's SDK mode; a failure is retried before the next message. */
  private async switchLive(): Promise<void> {
    const live = this.live;
    const want = sdkModeOf(this.mode);
    if (!live || live.sdkMode === want) return;
    try {
      const r = await live.query.setPermissionMode(want);
      const now = r?.mode;
      live.sdkMode = now === undefined || now === want ? want : undefined;
      if (live.sdkMode === undefined) {
        this.s.log?.warn(`Claude Code session ${this.sessionId}: the mode is ${String(now)}, not ${want}.`);
      }
    } catch (err) {
      live.sdkMode = undefined;
      this.s.log?.warn(`Claude Code session ${this.sessionId}: switching to ${want} failed: ${errText(err)}`);
    }
  }

  /** Before a message: the query must be in the session's SDK mode, else it is recreated (it resumes). */
  private async syncMode(live: Live): Promise<Live> {
    const want = sdkModeOf(this.mode);
    if (live.sdkMode === want) return live;
    await this.switchLive();
    if (this.live === live && live.sdkMode === want) return live;
    this.closeQuery();
    this.modelChanged = false;
    this.effortChanged = false;
    return this.ensureQuery();
  }

  async abort(): Promise<void> {
    // Stop answers open prompts with deny, so Claude can end the turn.
    this.permissions.cancelPending();
    this.plans.cancelPending();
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
    // Panel closed: a pending prompt resolves as denied.
    this.permissions.dispose();
    this.plans.dispose();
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
    const resuming = this.exists;
    const query = sdk.query({ prompt: input, options: this.options() });
    const live: Live = { query, input, resuming, started: false, sdkMode: sdkModeOf(this.mode) };
    this.live = live;
    void this.pump(live);
    return live;
  }

  private options(): Options {
    const { opts } = this.s;
    const model = sdkModel(this.model);
    const effort = this.sentEffort();
    this.queryModel = this.model;
    this.stderr = [];
    return {
      cwd: opts.cwd,
      additionalDirectories: [...opts.extraReadDirs],
      pathToClaudeCodeExecutable: this.s.executable,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(this.exists ? { resume: this._providerSessionId } : { sessionId: this._providerSessionId }),
      includePartialMessages: true,
      // Never acceptEdits / bypassPermissions: they would skip canUseTool (vault flaggers).
      permissionMode: sdkModeOf(this.mode),
      settingSources: [],
      mcpServersDelivery: 'argv',
      systemPrompt: {
        type: 'preset',
        preset: 'claude_code',
        append: systemText(opts, this.exists ? undefined : this.replay),
      },
      canUseTool: (toolName, input, o) => this.canUseTool(toolName, input, o),
      env: {
        ...process.env,
        CLAUDE_AGENT_SDK_CLIENT_APP: 'agentdesk',
        ...CLAUDE_QUIET_ENV,
      },
      stderr: (data) => {
        this.stderr.push(data);
        if (this.stderr.length > 20) this.stderr.shift();
      },
    };
  }

  /** Claude's permission callback: rule or inline prompt (Claude waits for the answer). */
  async canUseTool(
    toolName: string,
    input: Record<string, unknown>,
    o: CanUseToolOptions = {},
  ): Promise<PermissionResult> {
    if (this.disposed) return { behavior: 'deny', message: 'The AgentDesk session was closed.' };
    // Claude cancelled the call (interrupt): its open prompts are denied.
    const onAbort = () => {
      this.permissions.cancelPending();
      this.plans.cancelPending();
    };
    o.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      if (toolName === EXIT_PLAN_MODE) return await this.exitPlanMode(input);
      const { result, proposed } = await decideClaudeTool(
        {
          toolName,
          input,
          ...(o.toolUseID ? { toolUseID: o.toolUseID } : {}),
          ...(o.blockedPath ? { blockedPath: o.blockedPath } : {}),
          ...(o.decisionReason ? { decisionReason: o.decisionReason } : {}),
          ...(o.suppressAlwaysAllowRule ? { suppressAlwaysAllowRule: true } : {}),
        },
        {
          policy: this.policy,
          cwd: this.s.opts.cwd,
          ask: (q) => this.permissions.request(q),
          emit: (e) => {
            if (!this.disposed) this.emitter.fire(e);
          },
          nextId: () => `${this.sessionId}:r${++this.ruled}`,
        },
      );
      if (proposed && result.behavior === 'allow') this.mapper.noteProposed(o.toolUseID, proposed);
      return result;
    } finally {
      o.signal?.removeEventListener('abort', onAbort);
    }
  }

  /** `ExitPlanMode`: the plan card decides; approved = allowed and back to SDK `default`. */
  private async exitPlanMode(input: Record<string, unknown>): Promise<PermissionResult> {
    const answer = await this.plans.request(await planText(input));
    if (answer.decision === 'keepPlanning') {
      const message = answer.feedback
        ? `${KEEP_PLANNING_MESSAGE}\n\nThe user's feedback: ${answer.feedback}`
        : KEEP_PLANNING_MESSAGE;
      return { behavior: 'deny', message };
    }
    const live = this.live;
    if (live) live.sdkMode = undefined;
    // After Claude has the answer: make sure the query really left plan mode.
    setTimeout(() => void this.switchLive(), 0);
    return {
      behavior: 'allow',
      updatedInput: input,
      updatedPermissions: [{ type: 'setMode', mode: 'default', destination: 'session' }],
    };
  }

  private async pump(live: Live): Promise<void> {
    try {
      for await (const msg of live.query) {
        if (this.live !== live || this.disposed) break;
        this.onMessage(live, msg);
      }
      if (this.live === live) this.fireAll(this.mapper.endTurn({ error: { message: this.exitText('ended') } }));
    } catch (err) {
      if (this.live === live && !this.disposed) {
        const tail = this.stderrTail(3);
        if (this.fallBack(live, `${errText(err)} ${tail}`)) return;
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

  private onMessage(live: Live, msg: SDKMessage): void {
    const m = msg as unknown as ClaudeSdkMessage;
    if (m.type === 'system' && m.subtype === 'init') {
      this.exists = true;
      live.started = true;
      this.s.log?.info(
        `Claude Code session ${this.sessionId}: ${String(m.model)} via CLI ${String(m.claude_code_version)}.`,
      );
      if (typeof m.model === 'string') this.initModel = m.model;
    }
    const events = this.mapper.map(m);
    const error = events.find((e): e is Extract<AgentEvent, { type: 'error' }> => e.type === 'error');
    if (error && this.fallBack(live, `${error.message} ${this.stderrTail(3)}`)) return;
    // After an interrupt or an error result the SDK throws and the query is
    // over: close it now, so a message sent meanwhile starts a new query.
    if (error || events.some((e) => e.type === 'done' && e.reason === 'aborted')) this.closeQuery();
    this.fireAll(events);
    if (m.type === 'result') void this.reportContext(live, m);
  }

  /**
   * Chat header meter: after a `result`, the live query's `getContextUsage()`
   * (with its breakdown); when the query is over or the call fails, the
   * result's own usage and `modelUsage[model].contextWindow`.
   */
  private async reportContext(live: Live, m: ClaudeSdkMessage): Promise<void> {
    let e: AgentEvent | undefined;
    const getContextUsage = this.live === live ? live.query.getContextUsage?.bind(live.query) : undefined;
    if (getContextUsage) {
      try {
        e = contextFromUsage(await getContextUsage({ detail: 'summary' }));
      } catch (err) {
        this.s.log?.info(`Claude Code session ${this.sessionId}: no context usage (${errText(err)}).`);
      }
    }
    e ??= contextFromResult(m, this.initModel);
    if (e && !this.disposed) this.emitter.fire(e);
  }

  /**
   * S-38: resuming failed because Claude has no such conversation (before
   * it started): once per session, start a new Claude session with the
   * saved turns as context and resend the running turn's message.
   */
  private fallBack(live: Live, text: string): boolean {
    if (!live.resuming || live.started || this.fellBack || !this.mapper.turnRunning || !isUnknownSession(text)) {
      return false;
    }
    this.fellBack = true;
    const was = this._providerSessionId;
    this.closeQuery();
    this.exists = false;
    this._providerSessionId = randomUUID();
    this.replay = this.s.opts.history;
    this.s.log?.info(
      `Claude Code session ${this.sessionId}: Claude has no conversation ${was}; replaying the saved turns into ${this._providerSessionId}.`,
    );
    this.emitter.fire({ type: 'notice', level: 'info', code: 'replayed', text: REPLAYED_NOTICE });
    const message = this.lastMessage;
    if (message) {
      this.push(message).catch((err: unknown) =>
        this.fireAll(this.mapper.endTurn({ error: { message: errText(err) } })),
      );
    }
    return true;
  }

  private stderrTail(lines: number): string {
    return this.stderr.join('').trim().split(/\r?\n/).slice(-lines).join(' ');
  }

  private exitText(what: string): string {
    const tail = this.stderrTail(1);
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

const EXIT_PLAN_MODE = 'ExitPlanMode';

/** The plan of an `ExitPlanMode` call: `plan`, else the plan file it names. */
export async function planText(input: Record<string, unknown>): Promise<string> {
  if (typeof input.plan === 'string' && input.plan.trim()) return input.plan;
  const file = [input.planFilePath, input.filePath].find((f): f is string => typeof f === 'string' && !!f.trim());
  if (file) {
    try {
      return await fs.readFile(file, 'utf8');
    } catch {
      return `The plan is in ${file} (it could not be read).`;
    }
  }
  return 'Claude did not include the plan text.';
}

function sdkModel(model: string | undefined): string | undefined {
  return model && model !== DEFAULT_MODEL ? model : undefined;
}

/** The appended system prompt: AgentDesk's context, the approval rule, and (replay) the saved turns. */
function systemText(opts: StartSessionOptions, history?: readonly HistoryTurn[]): string {
  const extra = opts.extraReadDirs.length
    ? ` You may also read the work item's context folders: ${opts.extraReadDirs.join(', ')}.`
    : '';
  const parts = [
    opts.systemContext.trim(),
    `You are running inside AgentDesk. The session folder is ${opts.cwd}.${extra} You can read files there. File edits, shell commands, web requests and MCP tools need the user's approval in AgentDesk; make changes in the session folder, and never write into the context folders.`,
  ];
  if (history?.length) {
    const lines = history.map((t) => `${t.role === 'user' ? 'User' : 'Assistant'}: ${t.text}`);
    parts.push(`The conversation so far (continue it):\n\n${lines.join('\n\n')}`);
  }
  return parts.filter(Boolean).join('\n\n');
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
