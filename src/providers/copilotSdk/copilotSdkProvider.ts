// Copilot through the Copilot SDK (S-35): `@microsoft/copilot-sdk` 2.0.4,
// exact pin. The SDK ships the Copilot runtime in a per-platform package
// (`@microsoft/copilot-sdk-<platform>`), so no Copilot CLI install is
// needed; it signs in with the user's stored Copilot login or the `gh` CLI.
//
// - The SDK is loaded lazily (first New Session), never at activation, and
//   is not bundled: esbuild keeps it external and the .vsix ships it in
//   node_modules (see .vscodeignore).
// - One runtime per window: a child process over stdio
//   (`RuntimeConnection.forSpawnedStdio`), not the in-process FFI host, so a
//   runtime crash can't take the extension host down. `dispose` stops it
//   (`stop()`, then `forceStop()` after 5 s); the child also exits by itself
//   when the extension host dies (its stdin closes).
// - Available = the runtime starts and `getAuthStatus()` says signed in,
//   within 3 s; otherwise the registry falls back to vscode.lm and shows
//   `unavailableReason()` (with the login command when not signed in).
// - Telemetry is off (`COPILOT_TELEMETRY_DISABLED`, `telemetryEnabled: false`).
// - S-36: tool permissions go through permissionPolicy.ts and the
//   session's PermissionBroker (`permissions`, so the chat adds the vault
//   flagger): reads inside the session folders are approved by rule,
//   writes / shell / web / MCP ask inline. The SDK's permission handler
//   awaits the answer. Stop and dispose deny pending prompts.
// - S-36: tool calls, shell output and applied file edits come from the
//   event mapper; an approved write's planned before/after is handed to it,
//   so the applied edit carries its pre-edit content.
// - Resume: the SDK's own session (`providerSessionId` from the session's
//   front-matter, else the session id: S-35 sessions use the SDK id as
//   theirs) when it knows the id; otherwise (e.g. a session started on
//   vscode.lm) a new SDK session gets the saved turns as context, with a
//   notice, and its id becomes the new `providerSessionId`.
// - Modes (providers/modes.ts): acceptEdits / bypass are PermissionBroker
//   rules; the SDK stays at `permissions.mode: 'manual'` (never `allow-all`,
//   which would skip `onRequest` and the vault flaggers). Plan mode is the
//   runtime's own (`rpc.mode.set({ mode: 'plan' | 'interactive' })`,
//   @experimental: a failure is a warning notice). The agent asks to leave
//   it through `interaction.onExitPlanModeRequest`: a `planApproval`
//   (PlanGate) the chat's plan card answers; approved = `interactive` (never
//   autopilot), and the session is set back to `interactive` if the runtime
//   stayed in plan mode.
// - `ask` (auto-titles, wrap-up) is delegated to vscode.lm when given, so
//   it costs no SDK session.

import * as os from 'node:os';
import type * as SdkModule from '@microsoft/copilot-sdk';
import type {
  CopilotClient,
  CopilotSession,
  ExitPlanModeRequest,
  ExitPlanModeResult,
  Model,
  PermissionRequest,
  PermissionRequestResult,
  ResumeSessionOptions,
  SessionEvent,
} from '@microsoft/copilot-sdk';
import { PathPolicy } from '../../core/agent/pathPolicy';
import { PermissionBroker } from '../../core/agent/permissionBroker';
import { PlanGate } from '../../core/agent/planGate';
import { promptWithAttachments } from '../../core/context/attachments';
import { Emitter } from '../emitter';
import { modeAfterPlan, modeRuleKinds } from '../modes';
import type {
  AgentEvent,
  AgentMode,
  AgentProvider,
  AgentSession,
  AskOptions,
  Attachment,
  EffortLevel,
  HistoryTurn,
  ModelInfo,
  PermissionDecision,
  PlanDecision,
  SessionStatus,
  StartSessionOptions,
} from '../types';
import { mapEffort } from '../effort';
import { AUTO_MODEL, CopilotEventMapper, contextFromAttribution } from './eventMapper';
import { decidePermission, toolKind, type SdkPermissionRequest } from './permissionPolicy';

type Sdk = typeof SdkModule;

export const AVAILABILITY_TIMEOUT_MS = 3000;
const STOP_TIMEOUT_MS = 5000;
const ABORT_TIMEOUT_MS = 5000;
export const LOGIN_HINT =
  'Sign in with `gh auth login` (GitHub CLI) or `copilot login` (Copilot CLI) in a terminal, then start a new session.';

export interface ProviderLog {
  info(message: string): void;
  warn(message: string): void;
}

export interface CopilotSdkProviderOptions {
  log?: ProviderLog;
  /** One-shot requests (auto-titles, wrap-up); without it the provider has no `ask`. */
  ask?: (prompt: string, opts?: AskOptions) => Promise<string>;
  /** Loads the SDK module (tests pass a fake). */
  load?: () => Promise<Sdk>;
}

export class CopilotSdkProvider implements AgentProvider {
  readonly id = 'copilot' as const;
  readonly label = 'Copilot (SDK)';
  readonly ask?: (prompt: string, opts?: AskOptions) => Promise<string>;
  private readonly load: () => Promise<Sdk>;
  private sdk: Promise<Sdk> | undefined;
  private client: Promise<CopilotClient> | undefined;
  private reason: string | undefined;
  /** Reasoning effort levels per model id, from the last `listModels` (`[]` = none). */
  private readonly efforts = new Map<string, readonly string[]>();
  private disposed = false;

  constructor(private readonly o: CopilotSdkProviderOptions = {}) {
    this.load = o.load ?? loadSdk;
    if (o.ask) this.ask = o.ask;
  }

  async isAvailable(): Promise<boolean> {
    if (this.disposed) return false;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), AVAILABILITY_TIMEOUT_MS);
    });
    try {
      const r = await Promise.race([this.check(), timeout]);
      if (r === 'timeout') {
        // The start goes on in the background; a later session may get it.
        this.reason = `The Copilot SDK did not start within ${AVAILABILITY_TIMEOUT_MS / 1000} s.`;
        return false;
      }
      return r;
    } catch (err) {
      this.reason = `The Copilot SDK could not start: ${errText(err)}`;
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  unavailableReason(): string | undefined {
    return this.reason;
  }

  private async check(): Promise<boolean> {
    const client = await this.started();
    const auth = await client.getAuthStatus();
    if (!auth.isAuthenticated) {
      const status = auth.statusMessage ? ` (${auth.statusMessage})` : '';
      this.reason = `Copilot (SDK) is not signed in to GitHub${status}. ${LOGIN_HINT}`;
      return false;
    }
    this.reason = undefined;
    return true;
  }

  /** The started client; a failed start is forgotten so the next call retries. */
  private started(): Promise<CopilotClient> {
    if (!this.client) {
      const p = (async () => {
        const sdk = await this.module();
        const client = new sdk.CopilotClient({
          mode: 'coding-agent',
          runtime: sdk.RuntimeConnection.forSpawnedStdio({
            workingDirectory: os.homedir(),
            env: { ...process.env, COPILOT_TELEMETRY_DISABLED: 'true' },
          }),
          observability: { logLevel: 'warning' },
        });
        await client.start();
        this.o.log?.info('Copilot SDK runtime started.');
        return client;
      })();
      this.client = p;
      p.catch(() => {
        if (this.client === p) this.client = undefined;
      });
    }
    return this.client;
  }

  private module(): Promise<Sdk> {
    this.sdk ??= this.load();
    this.sdk.catch(() => (this.sdk = undefined));
    return this.sdk;
  }

  /** `auto` (Copilot picks) first, then what the plan offers; policy-disabled models are left out. */
  async listModels(): Promise<ModelInfo[]> {
    const client = await this.started();
    const models: Model[] = await client.listModels();
    const offered = models.filter((m) => m.id !== AUTO_MODEL && m.policy?.state !== 'disabled');
    for (const m of offered) {
      this.efforts.set(m.id, m.capabilities?.supports?.reasoningEffort ? (m.supportedReasoningEfforts ?? []) : []);
    }
    return [
      // Auto takes no effort: Copilot picks the model.
      { id: AUTO_MODEL, label: 'Auto', efforts: [] },
      ...offered.map((m) => ({ id: m.id, label: m.name || m.id, efforts: this.efforts.get(m.id) ?? [] })),
    ];
  }

  /**
   * The SDK `reasoningEffort` for `model`: the mapped level when the model
   * lists effort support, else nothing (Auto and unlisted models included).
   */
  private sdkEffort(model: string | undefined, effort: EffortLevel | undefined): string | undefined {
    if (!model || model === AUTO_MODEL) return undefined;
    return mapEffort(effort, this.efforts.get(model) ?? []);
  }

  startSession(opts: StartSessionOptions): Promise<AgentSession> {
    return this.open(opts);
  }

  resumeSession(sessionId: string, opts: StartSessionOptions): Promise<AgentSession> {
    return this.open(opts, sessionId);
  }

  /** `sessionId`: the AgentDesk session to resume (its SDK session is `opts.providerSessionId`, default the same id). */
  private async open(opts: StartSessionOptions, sessionId?: string): Promise<AgentSession> {
    const resumeId = sessionId ? (opts.providerSessionId ?? sessionId) : undefined;
    if (this.disposed) throw new Error('The Copilot SDK provider was shut down.');
    const client = await this.started();
    const policy = new PathPolicy({ readRoots: [opts.cwd, ...opts.extraReadDirs], writeRoots: [opts.cwd] });
    const ref: { wrapper?: CopilotSdkSession } = {};
    // Events sent while the session is created (session.start, the startup model) are kept for the wrapper.
    const early: SessionEvent[] = [];
    const startEffort = this.sdkEffort(opts.model, opts.effort);
    const config = (history?: readonly HistoryTurn[]): ResumeSessionOptions => ({
      workingDirectory: opts.cwd,
      events: {
        streaming: true,
        includeSubAgentStreamingEvents: false,
        onEvent: (e: SessionEvent) => (ref.wrapper ? ref.wrapper.onSdkEvent(e) : early.push(e)),
      },
      ...(opts.model && opts.model !== AUTO_MODEL ? { model: opts.model } : {}),
      ...(startEffort ? { inference: { reasoningEffort: startEffort } } : {}),
      systemMessage: { mode: 'append', content: systemText(opts, history) },
      permissions: {
        mode: 'manual',
        onRequest: (req: PermissionRequest) =>
          ref.wrapper ? ref.wrapper.onPermission(req) : { kind: 'reject', feedback: 'The session is not ready yet.' },
      },
      interaction: {
        onExitPlanModeRequest: (req: ExitPlanModeRequest) =>
          ref.wrapper ? ref.wrapper.onExitPlan(req) : { approved: false, feedback: 'The session is not ready yet.' },
      },
      github: { telemetryEnabled: false },
    });
    let session: CopilotSession;
    let notice: string | undefined;
    if (resumeId) {
      try {
        session = await client.resumeSession(resumeId, config());
      } catch (err) {
        this.o.log?.info(
          `Copilot SDK has no session ${resumeId} (${errText(err)}); starting one with the saved turns.`,
        );
        session = await client.createSession(config(opts.history));
        if (opts.history?.length) {
          notice =
            'Copilot (SDK) did not know this session, so the saved conversation was given to a new one as context.';
        }
      }
    } else {
      session = await client.createSession(config());
    }
    const wrapper = new CopilotSdkSession(
      sessionId ?? session.sessionId,
      session,
      policy,
      opts.cwd,
      !!sessionId,
      notice,
      { model: opts.model, effort: opts.effort, sdkEffort: (m, e) => this.sdkEffort(m, e) },
      opts.mode ?? 'default',
    );
    ref.wrapper = wrapper;
    for (const e of early) wrapper.onSdkEvent(e);
    if (opts.mode === 'plan') await wrapper.setSdkMode('plan');
    return wrapper;
  }

  /** Stops the runtime process (deactivation). */
  async dispose(): Promise<void> {
    this.disposed = true;
    const pending = this.client;
    this.client = undefined;
    if (!pending) return;
    let client: CopilotClient;
    try {
      client = await pending;
    } catch {
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const stopped = await Promise.race([
      client.stop().then(
        () => true,
        () => false,
      ),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), STOP_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
    if (!stopped) await client.forceStop().catch(() => undefined);
  }
}

class CopilotSdkSession implements AgentSession {
  private readonly emitter = new Emitter<AgentEvent>();
  readonly events = this.emitter.event;
  private readonly mapper: CopilotEventMapper;
  /** S-36: permission prompts of this session (the chat adds the vault flagger). */
  readonly permissions: PermissionBroker;
  /** S-36: the SDK's own id (front-matter `providerSessionId`). */
  readonly providerSessionId: string;
  private _status: SessionStatus = 'idle';
  private turn = 0;
  private ruled = 0;
  private turnEnd: (() => void) | undefined;
  private abortTimer: NodeJS.Timeout | undefined;
  private pendingModel: string | undefined;
  /** The model picked for the session (`auto` included), and the effort. */
  private model: string | undefined;
  private effort: EffortLevel | undefined;
  private effortChanged = false;
  private readonly sdkEffort: (model: string | undefined, effort: EffortLevel | undefined) => string | undefined;
  /** Plan mode: exit-plan requests waiting for the plan card. */
  private readonly plans: PlanGate;
  /** A failed switch to plan mode at the start, shown when the first turn starts. */
  private modeNotice: string | undefined;
  private disposed = false;

  constructor(
    readonly sessionId: string,
    private readonly sdk: CopilotSession,
    private readonly policy: PathPolicy,
    private readonly cwd: string,
    resumed: boolean,
    private startNotice: string | undefined,
    choice: {
      model: string | undefined;
      effort: EffortLevel | undefined;
      sdkEffort: (model: string | undefined, effort: EffortLevel | undefined) => string | undefined;
    },
    private mode: AgentMode = 'default',
  ) {
    this.model = choice.model;
    this.effort = choice.effort;
    this.sdkEffort = choice.sdkEffort;
    this.mapper = new CopilotEventMapper(sessionId, resumed);
    this.providerSessionId = sdk.sessionId;
    this.permissions = new PermissionBroker({ emit: (e) => this.emitter.fire(e), idPrefix: sessionId });
    this.permissions.setModeRules(modeRuleKinds(this.mode), this.mode);
    this.plans = new PlanGate({
      emit: (e) => {
        if (!this.disposed) this.emitter.fire(e);
      },
      idPrefix: sessionId,
      onAnswer: (a) => {
        const next = modeAfterPlan(a.decision);
        if (next) this.applyMode(next);
      },
    });
  }

  setMode(mode: AgentMode): void {
    if (mode === this.mode) return;
    const wasPlan = this.mode === 'plan';
    this.applyMode(mode);
    // While a plan waits for its answer, the runtime switches after it (onExitPlan).
    if (wasPlan !== (mode === 'plan') && !this.plans.pendingIds.length) {
      void this.setSdkMode(mode === 'plan' ? 'plan' : 'interactive');
    }
  }

  respondPlan(requestId: string, decision: PlanDecision, feedback?: string): void {
    this.plans.respond(requestId, decision, feedback);
  }

  private applyMode(mode: AgentMode): void {
    this.mode = mode;
    this.permissions.setModeRules(modeRuleKinds(mode), mode);
  }

  /** The runtime's own mode (@experimental RPC); a failure is a warning in the chat. */
  async setSdkMode(mode: 'plan' | 'interactive', expectedMode?: 'plan'): Promise<void> {
    try {
      await this.sdk.rpc.mode.set({ mode, ...(expectedMode ? { expectedMode } : {}) });
    } catch (err) {
      if (this.disposed) return;
      const text = `Copilot could not switch to ${mode === 'plan' ? 'plan mode' : 'normal mode'}: ${errText(err)}`;
      // Before the first turn nobody listens yet: shown when the turn starts.
      if (this.turn === 0) this.modeNotice = text;
      else this.emitter.fire({ type: 'notice', level: 'warning', code: 'modeFailed', text });
    }
  }

  /** `interaction.onExitPlanModeRequest`: the plan card decides. */
  async onExitPlan(req: ExitPlanModeRequest): Promise<ExitPlanModeResult> {
    if (this.disposed) return { approved: false, feedback: 'The AgentDesk session was closed.' };
    const plan = req.planContent?.trim() ? req.planContent : req.summary;
    const answer = await this.plans.request(plan || 'Copilot did not include the plan text.');
    if (answer.decision === 'keepPlanning') {
      return { approved: false, ...(answer.feedback ? { feedback: answer.feedback } : {}) };
    }
    // Never autopilot: AgentDesk keeps asking through the broker.
    const action = ['interactive', 'exit_only'].find((a) => req.actions.includes(a));
    // After the runtime has the answer: leave plan mode if it did not.
    setTimeout(() => void this.setSdkMode('interactive', 'plan'), 0);
    return { approved: true, ...(action ? { selectedAction: action } : {}) };
  }

  /** Every SDK event of this session (registered through `events.onEvent` at creation). */
  onSdkEvent(e: SessionEvent): void {
    if (this.disposed) return;
    const events = this.mapper.map(e);
    this.fireAll(events);
    if (events.some((x) => x.type === 'done' || x.type === 'error')) void this.reportContext();
  }

  /**
   * Chat header meter: after each turn, the experimental per-category
   * breakdown. On failure the `session.usage_info` numbers stay.
   */
  private async reportContext(): Promise<void> {
    try {
      const r = await this.sdk.rpc.metadata.getContextAttribution();
      const e = contextFromAttribution(r.contextAttribution);
      if (e && !this.disposed) this.emitter.fire(e);
    } catch {
      // Experimental RPC: an older runtime may not have it.
    }
  }

  get status(): SessionStatus {
    return this._status;
  }

  async send(prompt: string, attachments?: readonly Attachment[]): Promise<void> {
    if (this.mapper.turnRunning) throw new Error('A turn is already running.');
    const done = new Promise<void>((resolve) => (this.turnEnd = resolve));
    this._status = 'running';
    this.emitter.fire({ type: 'turnStart', turnId: `${this.sessionId}:${++this.turn}` });
    if (this.startNotice) {
      this.emitter.fire({ type: 'notice', level: 'info', code: 'replayed', text: this.startNotice });
      this.startNotice = undefined;
    }
    if (this.modeNotice) {
      this.emitter.fire({ type: 'notice', level: 'warning', code: 'modeFailed', text: this.modeNotice });
      this.modeNotice = undefined;
    }
    this.fireAll(this.mapper.beginTurn());
    try {
      const model = this.pendingModel;
      const effortChanged = this.effortChanged;
      this.pendingModel = undefined;
      this.effortChanged = false;
      // The effort goes with `setModel`; Auto takes none (Copilot picks the model).
      const target = model ?? (effortChanged ? this.model : undefined);
      if (target && (model || target !== AUTO_MODEL)) {
        const reasoningEffort = this.sdkEffort(target, this.effort);
        await this.sdk.setModel(target, reasoningEffort ? { reasoningEffort } : undefined);
      }
      await this.sdk.send({ prompt: promptWithAttachments(prompt, attachments) });
    } catch (err) {
      this.fireAll(this.mapper.endTurn({ error: { message: errText(err) } }));
    }
    return done;
  }

  setModel(model: string): void {
    this.model = model;
    if (model !== this.mapper.currentModel) this.pendingModel = model;
  }

  setEffort(effort: EffortLevel | undefined): void {
    if (effort === this.effort) return;
    this.effort = effort;
    this.effortChanged = true;
  }

  respond(requestId: string, decision: PermissionDecision): void {
    this.permissions.respond(requestId, decision);
  }

  /** The SDK's permission handler: rule or inline prompt (the SDK waits for the answer). */
  async onPermission(req: PermissionRequest): Promise<PermissionRequestResult> {
    if (this.disposed) return { kind: 'reject', feedback: 'The AgentDesk session was closed.' };
    const r = req as SdkPermissionRequest;
    this.mapper.noteRequestKind(r.toolCallId, toolKind(r.kind));
    const { result, proposed } = await decidePermission(r, {
      policy: this.policy,
      cwd: this.cwd,
      ask: (q) => this.permissions.request(q),
      emit: (e) => {
        if (!this.disposed) this.emitter.fire(e);
      },
      nextId: () => `${this.sessionId}:r${++this.ruled}`,
    });
    if (proposed) this.mapper.noteProposed(r.toolCallId, proposed);
    return result;
  }

  async abort(): Promise<void> {
    // Stop answers open prompts with deny, so the SDK can end the turn.
    this.permissions.cancelPending();
    this.plans.cancelPending();
    if (!this.mapper.turnRunning) return;
    try {
      await this.sdk.abort();
    } catch {
      // The turn is ended below if the SDK does not report it.
    }
    clearTimeout(this.abortTimer);
    this.abortTimer = setTimeout(() => this.fireAll(this.mapper.endTurn({ aborted: true })), ABORT_TIMEOUT_MS);
  }

  async dispose(): Promise<void> {
    clearTimeout(this.abortTimer);
    // Panel closed: a pending prompt resolves as denied.
    this.permissions.dispose();
    this.plans.dispose();
    if (this.mapper.turnRunning) await this.sdk.abort().catch(() => undefined);
    this.disposed = true;
    await this.sdk.disconnect().catch(() => undefined);
    this.turnEnd?.();
    this.emitter.dispose();
  }

  private fireAll(events: readonly AgentEvent[]): void {
    for (const e of events) {
      if (e.type === 'done' || e.type === 'error') {
        clearTimeout(this.abortTimer);
        this._status = e.type === 'error' ? 'error' : 'idle';
      }
      this.emitter.fire(e);
      if (e.type === 'done' || e.type === 'error') {
        const end = this.turnEnd;
        this.turnEnd = undefined;
        end?.();
      }
    }
  }
}

/** The appended system message: AgentDesk's context, the approval rule, and (replay) the saved turns. */
function systemText(opts: StartSessionOptions, history?: readonly HistoryTurn[]): string {
  const extra = opts.extraReadDirs.length
    ? ` You may also read the work item's context folders: ${opts.extraReadDirs.join(', ')}.`
    : '';
  const parts = [
    opts.systemContext.trim(),
    `The session folder is ${opts.cwd}.${extra} You can read files there. File edits, shell commands and web requests need the user's approval in AgentDesk; make changes in the session folder, and never write into the context folders.`,
  ];
  if (history?.length) {
    const lines = history.map((t) => `${t.role === 'user' ? 'User' : 'Assistant'}: ${t.text}`);
    parts.push(`The conversation so far (continue it):\n\n${lines.join('\n\n')}`);
  }
  return parts.filter(Boolean).join('\n\n');
}

/**
 * The SDK's CommonJS build, through `require` (kept external by esbuild):
 * the extension bundle is CommonJS, and this keeps the SDK out of activation.
 */
async function loadSdk(): Promise<Sdk> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('@microsoft/copilot-sdk') as Sdk;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
