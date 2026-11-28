// Batches stream events for a webview (performance rule 7): text deltas are
// buffered and posted at most once per interval (default 50 ms), adjacent
// deltas of the same message merged into one. Any other event flushes the
// buffer at once, so order is kept and turn ends are never delayed.

import type { StreamEvent } from '../../shared/protocol/chat';

export interface StreamBatcherOptions {
  intervalMs?: number;
  now?: () => number;
}

export class StreamBatcher {
  private buffer: StreamEvent[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastPost = Number.NEGATIVE_INFINITY;
  private disposed = false;
  private readonly intervalMs: number;
  private readonly now: () => number;

  constructor(
    private readonly post: (events: StreamEvent[]) => void,
    options: StreamBatcherOptions = {},
  ) {
    this.intervalMs = options.intervalMs ?? 50;
    this.now = options.now ?? Date.now;
  }

  push(event: StreamEvent): void {
    if (this.disposed) return;
    const last = this.buffer.at(-1);
    if (event.type === 'textDelta' && last?.type === 'textDelta' && last.messageId === event.messageId) {
      this.buffer[this.buffer.length - 1] = { ...last, text: last.text + event.text };
    } else {
      this.buffer.push(event);
    }
    if (event.type !== 'textDelta') return this.flush();
    if (this.timer) return;
    const wait = this.lastPost + this.intervalMs - this.now();
    if (wait <= 0) return this.flush();
    this.timer = setTimeout(() => this.flush(), wait);
  }

  /** Posts everything buffered now. */
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.disposed || this.buffer.length === 0) return;
    const events = this.buffer;
    this.buffer = [];
    this.lastPost = this.now();
    this.post(events);
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.buffer = [];
    this.disposed = true;
  }
}
