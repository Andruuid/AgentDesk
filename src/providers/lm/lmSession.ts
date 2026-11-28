// One chat session on a vscode.lm model (S-18), written against a small
// port so it runs in Node tests. lmProvider.ts implements the port with
// vscode.lm. The session keeps earlier turns in memory and sends them with
// every request (S-19 adds persistence).

import { Emitter } from '../emitter';
import type { AgentEvent, AgentSession, PermissionDecision, SessionStatus } from '../types';
import { type ChatTurn, type MappedLmError, NO_MODEL_MESSAGE, mapLmError } from './lmMessages';

export interface LmModelPort {
  readonly id: string;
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
  private readonly history: ChatTurn[] = [];
  private turn = 0;
  private controller: AbortController | undefined;
  private model: LmModelPort | undefined;
  private _status: SessionStatus = 'idle';

  constructor(
    readonly sessionId: string,
    private readonly port: LmPort,
    private readonly systemContext: string,
    private readonly preferredModel?: string,
  ) {}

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
      if (this.turn === 1)
        this.emitter.fire({ type: 'session', sessionId: this.sessionId, model: this.model.id, resumed: false });

      for await (const chunk of this.model.stream(this.systemContext, this.history, prompt, controller.signal)) {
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
