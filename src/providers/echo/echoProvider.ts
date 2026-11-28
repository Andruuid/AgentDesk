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
  /** Characters exchanged so far (the fake context meter grows with them). */
  private chars = 0;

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
      this.chars += prompt.length + text.length;
      this.emitter.fire(echoContext(this.chars));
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

/** A fake `context` event (chat header meter in test mode): fixed overhead plus ~1 token per 4 characters. */
export function echoContext(chars: number): AgentEvent {
  const fixed = [
    { id: 'system_prompt', name: 'System prompt', tokens: 3_100 },
    { id: 'system_tools', name: 'System tools', tokens: 12_400 },
  ];
  const limit = 200_000;
  const buffer = 33_000;
  const messages = Math.ceil(chars / 4);
  const used = fixed.reduce((n, c) => n + c.tokens, messages);
  return {
    type: 'context',
    usedTokens: used,
    limitTokens: limit,
    categories: [
      ...fixed,
      { id: 'messages', name: 'Messages', tokens: messages },
      { id: 'free_space', name: 'Free space', tokens: Math.max(0, limit - used - buffer) },
      { id: 'autocompact_buffer', name: 'Autocompact buffer', tokens: buffer },
    ],
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
