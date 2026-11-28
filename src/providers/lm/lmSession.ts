// One chat session on a vscode.lm model (S-18), written against a small
// port so it runs in Node tests. lmProvider.ts implements the port with
// vscode.lm. The session keeps earlier turns in memory and sends them with
// every request. S-19: a resumed session starts with the saved turns, and a
// history over the model's input limit drops its oldest turns with a notice.
// S-22: with tools (and a model port that supports `request`) a turn runs
// the tool loop (toolLoop.ts); permission prompts go through the session's
// PermissionBroker (`respond`); Stop and dispose deny pending prompts. Only
// the turn's text is kept as history, not the tool exchanges.
// Modes: acceptEdits / bypass are PermissionBroker rules (providers/modes.ts);
// vscode.lm has no plan mode (a saved `plan` session runs in `default`).
// S-25: `send(prompt, attachments)` puts the attached files' blocks after
// the prompt in the request's user message (lmMessages.requestPrompt).

import { PermissionBroker } from '../../core/agent/permissionBroker';
import { Emitter } from '../emitter';
import { modeRuleKinds } from '../modes';
import type { AgentEvent, AgentMode, AgentSession, Attachment, PermissionDecision, SessionStatus } from '../types';

export const LM_NO_PLAN_REASON = 'vscode.lm has no plan mode.';
import {
  type ChatTurn,
  INPUT_BUDGET_SHARE,
  type MappedLmError,
  NO_MODEL_MESSAGE,
  estimateTokens,
  firstKeptTurn,
  mapLmError,
  requestPrompt,
} from './lmMessages';
import { type LmResponsePart, type LmToolDef, type LoopMessage, type LoopTool, runToolLoop } from './toolLoop';

export interface LmModelPort {
  readonly id: string;
  /** `LanguageModelChat.maxInputTokens`; undefined = no limit known. */
  readonly maxInputTokens?: number;
  /** `LanguageModelChat.countTokens`; the char estimate is used without it or when it throws. */
  countTokens?(text: string): Promise<number>;
  /**
   * Sends one request and yields text chunks. The signal aborts it (the
   * vscode adapter cancels its CancellationToken). May throw before or
   * while streaming; consent is asked on the first request.
   */
  stream(
    systemContext: string,
    history: readonly ChatTurn[],
    prompt: string,
    signal: AbortSignal,
  ): AsyncIterable<string>;
  /**
   * S-22: one request with tools (`sendRequest` with `tools`); yields text
   * and tool-call parts. Without it the session never offers tools.
   */
  request?(
    systemContext: string,
    messages: readonly LoopMessage[],
    tools: readonly LmToolDef[],
    signal: AbortSignal,
  ): AsyncIterable<LmResponsePart>;
}

export interface LmPort {
  /** The model to use, or undefined when none is available. May throw. */
  selectModel(preferred?: string): Promise<LmModelPort | undefined>;
}

export class LmSession implements AgentSession {
  private readonly emitter = new Emitter<AgentEvent>();
  readonly events = this.emitter.event;
  private readonly history: ChatTurn[];
  private readonly resumed: boolean;
  private turn = 0;
  private controller: AbortController | undefined;
  private model: LmModelPort | undefined;
  private _status: SessionStatus = 'idle';
  /** Turns left out of the last request (a notice is shown when it changes). */
  private dropped = 0;
  /** Model id last reported with a `session` event (S-20: re-reported after a switch). */
  private announced: string | undefined;
  /** S-22: permission prompts of this session's tools. */
  readonly permissions: PermissionBroker;
  readonly unsupportedModes: Partial<Record<AgentMode, string>> = { plan: LM_NO_PLAN_REASON };

  constructor(
    readonly sessionId: string,
    private readonly port: LmPort,
    private readonly systemContext: string,
    private preferredModel?: string,
    /** Saved turns of a resumed session, oldest first. */
    history: readonly ChatTurn[] = [],
    /** S-22: tools the model may call. */
    private readonly tools: readonly LoopTool[] = [],
  ) {
    this.permissions = new PermissionBroker({ emit: (e) => this.emitter.fire(e), idPrefix: sessionId });
    this.history = history.map((t) => ({ ...t }));
    this.resumed = history.length > 0;
  }

  get status(): SessionStatus {
    return this._status;
  }

  /** Plan mode is not offered (`unsupportedModes`); it asks like `default`. */
  setMode(mode: AgentMode): void {
    const m = mode === 'plan' ? 'default' : mode;
    this.permissions.setModeRules(modeRuleKinds(m), m);
  }

  /** Earlier turns, oldest first (a copy). */
  get turns(): ChatTurn[] {
    return this.history.map((t) => ({ ...t }));
  }

  async send(userPrompt: string, attachments?: readonly Attachment[]): Promise<void> {
    // S-25: attached files go into this request's user message (and so into the in-memory history).
    const prompt = requestPrompt(userPrompt, attachments);
    if (this.controller) throw new Error('A turn is already running.');
    const controller = new AbortController();
    this.controller = controller;
    this._status = 'running';
    const turnId = `${this.sessionId}:${++this.turn}`;
    const messageId = `${turnId}:a`;
    this.emitter.fire({ type: 'turnStart', turnId });
    let text = '';
    try {
      this.model ??= await this.port.selectModel(this.preferredModel);
      if (controller.signal.aborted) return this.finishAborted(prompt, messageId, text);
      if (!this.model) return this.fail({ code: 'modelNotFound', message: NO_MODEL_MESSAGE, retryable: true });
      if (this.model.id !== this.announced) {
        this.announced = this.model.id;
        this.emitter.fire({ type: 'session', sessionId: this.sessionId, model: this.model.id, resumed: this.resumed });
      }

      const history = await this.fitHistory(this.model, prompt);
      if (controller.signal.aborted) return this.finishAborted(prompt, messageId, text);
      const model = this.model;
      if (this.tools.length && model.request) {
        const r = await runToolLoop({
          request: (messages, defs, signal) => model.request!(this.systemContext, messages, defs, signal),
          history,
          prompt,
          tools: this.tools,
          turnId,
          signal: controller.signal,
          emit: (e) => this.emitter.fire(e),
          permissions: this.permissions,
        });
        this.history.push({ role: 'user', text: prompt }, { role: 'assistant', text: r.text });
        this.reportContext(model);
        this._status = 'idle';
        this.emitter.fire({ type: 'done', reason: r.reason, text: r.text });
        return;
      }
      for await (const chunk of this.model.stream(this.systemContext, history, prompt, controller.signal)) {
        if (controller.signal.aborted) break;
        if (!chunk) continue;
        text += chunk;
        this.emitter.fire({ type: 'textDelta', messageId, text: chunk });
      }
      if (controller.signal.aborted) return this.finishAborted(prompt, messageId, text);
      this.history.push({ role: 'user', text: prompt }, { role: 'assistant', text });
      this.emitter.fire({ type: 'message', messageId, text });
      this.reportContext(model);
      this._status = 'idle';
      this.emitter.fire({ type: 'done', reason: 'completed', text });
    } catch (err) {
      // A cancelled request may reject with a CancellationError: that is a Stop, not an error.
      if (controller.signal.aborted) return this.finishAborted(prompt, messageId, text);
      if (text) this.emitter.fire({ type: 'message', messageId, text });
      // Forget the model after NotFound etc., so the next turn selects again.
      this.model = undefined;
      this.fail(mapLmError(err));
    } finally {
      this.controller = undefined;
    }
  }

  /**
   * The history that fits the model's input limit, oldest turns dropped
   * first. Cheap path: a char estimate; the model's own countTokens only
   * runs once the estimate is past half the budget.
   */
  private async fitHistory(model: LmModelPort, prompt: string): Promise<readonly ChatTurn[]> {
    const limit = model.maxInputTokens;
    if (!limit || this.history.length === 0) return this.history;
    let budget = Math.floor(limit * INPUT_BUDGET_SHARE) - estimateTokens(this.systemContext) - estimateTokens(prompt);
    let sizes = this.history.map((t) => estimateTokens(t.text));
    if (sizes.reduce((a, b) => a + b, 0) > budget / 2 && model.countTokens) {
      const count = async (s: string): Promise<number> => {
        try {
          return await model.countTokens!(s);
        } catch {
          return estimateTokens(s);
        }
      };
      const [system, own, ...each] = await Promise.all([
        count(this.systemContext),
        count(prompt),
        ...this.history.map((t) => count(t.text)),
      ]);
      budget = Math.floor(limit * INPUT_BUDGET_SHARE) - system! - own!;
      sizes = each;
    }
    const start = firstKeptTurn(this.history, sizes, budget);
    if (start !== this.dropped) {
      this.dropped = start;
      if (start > 0) {
        this.emitter.fire({
          type: 'notice',
          level: 'warning',
          code: 'historyTrimmed',
          text: `The conversation is longer than ${model.id} accepts (about ${limit.toLocaleString('en-US')} tokens): the oldest ${start} of ${this.history.length} earlier messages were left out of this request.`,
        });
      }
    }
    return start > 0 ? this.history.slice(start) : this.history;
  }

  /**
   * Chat header meter: a rough figure (char estimate of the system context
   * and the history the next request sends) against `maxInputTokens`; no
   * breakdown, no `countTokens` calls. Nothing when the limit is unknown.
   */
  private reportContext(model: LmModelPort): void {
    const limit = model.maxInputTokens;
    if (!limit) return;
    const kept = this.history.slice(this.dropped);
    const used = kept.reduce((n, t) => n + estimateTokens(t.text), estimateTokens(this.systemContext));
    this.emitter.fire({ type: 'context', usedTokens: used, limitTokens: limit });
  }

  /** Stop keeps the partial text, in the transcript and in the history. */
  private finishAborted(prompt: string, messageId: string, text: string): void {
    this.history.push({ role: 'user', text: prompt }, { role: 'assistant', text });
    if (text) this.emitter.fire({ type: 'message', messageId, text });
    this._status = 'idle';
    this.emitter.fire({ type: 'done', reason: 'aborted', text });
  }

  private fail(e: MappedLmError): void {
    this._status = 'error';
    this.emitter.fire({ type: 'error', ...e });
  }

  /** S-20 model picker: the next turn selects `model` (a running turn keeps its model). */
  setModel(model: string): void {
    if (model === this.preferredModel) return;
    this.preferredModel = model;
    this.model = undefined;
  }

  respond(requestId: string, decision: PermissionDecision): void {
    this.permissions.respond(requestId, decision);
  }

  async abort(): Promise<void> {
    this.controller?.abort();
    this.permissions.cancelPending();
  }

  async dispose(): Promise<void> {
    this.controller?.abort();
    // Panel closed: a pending prompt resolves as denied.
    this.permissions.dispose();
    this.emitter.dispose();
  }
}
