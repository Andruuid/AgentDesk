// Echo provider (S-05): answers "echo: <prompt>" in several deltas. It is the
// test double for CI and Test mode and needs no account or network.

import { randomUUID } from 'node:crypto';
import { Emitter } from '../emitter';
import type {
  AgentEvent,
  AgentProvider,
  AgentSession,
  PermissionDecision,
  SessionStatus,
  StartSessionOptions,
} from '../types';

export interface EchoOptions {
  /** Delay between deltas in ms. 0 still yields between deltas. */
  delayMs?: number;
}

export class EchoProvider implements AgentProvider {
  readonly id = 'echo' as const;
  readonly label = 'Echo (test)';

  constructor(private readonly options: EchoOptions = {}) {}

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async startSession(_opts: StartSessionOptions): Promise<AgentSession> {
    return new EchoSession(randomUUID(), this.options.delayMs ?? 30);
  }

  /** Echo needs no history: it only repeats the prompt. */
  async resumeSession(sessionId: string, _opts: StartSessionOptions): Promise<AgentSession> {
    return new EchoSession(sessionId, this.options.delayMs ?? 30);
  }
}

/** "echo: hello world" → ["echo: ", "hello ", "world"]: always ≥ 2 chunks. */
export function echoChunks(prompt: string): string[] {
  return ['echo: ', ...(prompt.match(/\S+\s*|\s+/g) ?? [])];
}

class EchoSession implements AgentSession {
  private readonly emitter = new Emitter<AgentEvent>();
  readonly events = this.emitter.event;
  private turn = 0;
  private aborted = false;
  private running = false;

  get status(): SessionStatus {
    return this.running ? 'running' : 'idle';
  }

  constructor(
    readonly sessionId: string,
    private readonly delayMs: number,
  ) {}

  /** Test double: accepts the effort and ignores it. */
  setEffort(): void {}

  async send(prompt: string): Promise<void> {
    if (this.running) throw new Error('A turn is already running.');
    this.running = true;
    this.aborted = false;
    const turnId = `${this.sessionId}:${++this.turn}`;
    const messageId = `${turnId}:a`;
    this.emitter.fire({ type: 'turnStart', turnId });
    let text = '';
    try {
      for (const chunk of echoChunks(prompt)) {
        if (this.aborted) break;
        text += chunk;
        this.emitter.fire({ type: 'textDelta', messageId, text: chunk });
        await sleep(this.delayMs);
      }
      this.emitter.fire({ type: 'message', messageId, text });
      this.emitter.fire({ type: 'done', reason: this.aborted ? 'aborted' : 'completed', text });
    } finally {
      this.running = false;
    }
  }

  respond(_requestId: string, _decision: PermissionDecision): void {
    // The echo provider never asks for permission.
  }

  async abort(): Promise<void> {
    if (this.running) this.aborted = true;
  }

  async dispose(): Promise<void> {
    this.aborted = true;
    this.emitter.dispose();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
