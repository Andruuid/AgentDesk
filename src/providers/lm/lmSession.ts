// One chat session on a vscode.lm model (S-18), written against a small
// port so it runs in Node tests. lmProvider.ts implements the port with
// vscode.lm. The session keeps earlier turns in memory and sends them with
// every request. S-19: a resumed session starts with the saved turns, and a
// history over the model's input limit drops its oldest turns with a notice.

import { Emitter } from '../emitter';
import type { AgentEvent, AgentSession, PermissionDecision, SessionStatus } from '../types';
import {
  type ChatTurn,
  INPUT_BUDGET_SHARE,
  type MappedLmError,
  NO_MODEL_MESSAGE,
  estimateTokens,
  firstKeptTurn,
  mapLmError,
} from './lmMessages';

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

  constructor(
    readonly sessionId: string,
    private readonly port: LmPort,
    private readonly systemContext: string,
    private preferredModel?: string,
    /** Saved turns of a resumed session, oldest first. */
    history: readonly ChatTurn[] = [],
  ) {
    this.history = history.map((t) => ({ ...t }));
    this.resumed = history.length > 0;
  }

  get status(): SessionStatus {
    return this._status;
  }

  /** Earlier turns, oldest first (a copy). */
  get turns(): ChatTurn[] {
    return this.history.map((t) => ({ ...t }));
  }

  async send(prompt: string): Promise<void> {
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
      for await (const chunk of this.model.stream(this.systemContext, history, prompt, controller.signal)) {
        if (controller.signal.aborted) break;
        if (!chunk) continue;
        text += chunk;
        this.emitter.fire({ type: 'textDelta', messageId, text: chunk });
      }
      if (controller.signal.aborted) return this.finishAborted(prompt, messageId, text);
      this.history.push({ role: 'user', text: prompt }, { role: 'assistant', text });
      this.emitter.fire({ type: 'message', messageId, text });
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

  respond(_requestId: string, _decision: PermissionDecision): void {
    // vscode.lm chat runs no tools in S-18, so it never asks for permission.
  }

  async abort(): Promise<void> {
    this.controller?.abort();
  }

  async dispose(): Promise<void> {
    this.controller?.abort();
    this.emitter.dispose();
  }
}
