// Context-window meter in the chat header. No vscode import.
//
// Keeps the last `context` event of the session and posts it as a
// `context` host message when it changes and when the webview loads. The
// front-matter keeps a compact `context: { used, limit }` (no breakdown),
// so a reopened session shows the percentage at once; a figure that arrives
// after the turn ended (Claude's `getContextUsage`, Copilot's attribution)
// asks for one more save.

import type { AgentEvent, ContextCategory } from '../../providers/types';
import type { HostToWebview } from '../../shared/protocol/chat';
import type { ChatModule } from './chatController';

export interface ContextFigures {
  used: number;
  limit: number;
}

export interface ContextUsageOptions {
  /** The session's saved figures (front-matter `context`). */
  initial?: ContextFigures;
  view: { post(msg: HostToWebview): void };
  /** Records the figures in the session front-matter (written at the next save). */
  record(c: ContextFigures): void;
  /** Saves the front-matter again; called when new figures arrive between turns. */
  save?(): void;
}

interface ContextValue {
  usedTokens: number;
  limitTokens: number;
  categories?: ContextCategory[];
}

export class ContextUsageModule implements ChatModule {
  private value: ContextValue | undefined;
  private last = '';
  private running = false;

  constructor(private readonly o: ContextUsageOptions) {
    const c = o.initial;
    if (c && c.limit > 0) this.value = { usedTokens: c.used, limitTokens: c.limit };
  }

  onReady(): void {
    this.last = '';
    this.post();
  }

  onEvent(e: AgentEvent): void {
    if (e.type === 'turnStart') this.running = true;
    else if (e.type === 'done' || e.type === 'error') this.running = false;
    if (e.type !== 'context' || !(e.limitTokens > 0)) return;
    const before = this.value;
    this.value = {
      usedTokens: e.usedTokens,
      limitTokens: e.limitTokens,
      ...(e.categories?.length ? { categories: e.categories } : {}),
    };
    this.post();
    if (before?.usedTokens === e.usedTokens && before.limitTokens === e.limitTokens) return;
    this.o.record({ used: e.usedTokens, limit: e.limitTokens });
    if (!this.running) this.o.save?.();
  }

  private post(): void {
    if (!this.value) return;
    const msg: HostToWebview = { type: 'context', ...this.value };
    const json = JSON.stringify(msg);
    if (json === this.last) return;
    this.last = json;
    this.o.view.post(msg);
  }
}
