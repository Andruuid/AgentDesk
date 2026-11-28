// Chunked byte transfer, receiving side (S-14). No vscode import.
//
// A file dropped from the OS onto the detail panel arrives from the webview
// as numbered chunks (protocol: shared/protocol/item.ts, dropFiles …
// dropEnd). ChunkStream turns them into the AsyncIterable that
// contextRepo.addContextBytes writes, so a transfer is complete or absent:
// - chunks must come in order (0, 1, 2, …) and add up to the declared size;
//   `end(count)` must name the number of chunks sent;
// - anything else (out of order, too many bytes, too many queued, abort,
//   panel closed) makes the iterator throw, and addContextBytes removes its
//   temp file.
// `onWritten(index)` fires once the consumer has taken (written) a chunk
// and asks for the next one: the host acks it, which is the webview's flow
// control (at most a few chunks in flight, so memory stays bounded).

export class ChunkStreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChunkStreamError';
  }
}

export interface ChunkStreamOptions {
  /** Declared file size in bytes. */
  readonly expectedBytes: number;
  /** Chunks received but not yet written before the transfer fails (default 16). */
  readonly maxQueued?: number;
  /** Chunk `index` was written by the consumer. */
  readonly onWritten?: (index: number) => void;
}

export class ChunkStream implements AsyncIterable<Uint8Array> {
  private readonly queue: Uint8Array[] = [];
  private nextIndex = 0;
  private received = 0;
  private ended = false;
  private error: ChunkStreamError | undefined;
  private wake: (() => void) | undefined;
  private iterating = false;

  constructor(private readonly o: ChunkStreamOptions) {}

  /** True once ended or failed: later messages for this transfer are ignored. */
  get closed(): boolean {
    return this.ended || this.error !== undefined;
  }

  push(index: number, bytes: Uint8Array): void {
    if (this.closed) return;
    if (index !== this.nextIndex) return this.fail(`chunk ${index} arrived, expected ${this.nextIndex}`);
    if (this.received + bytes.byteLength > this.o.expectedBytes) {
      return this.fail(`more bytes than the declared ${this.o.expectedBytes}`);
    }
    if (this.queue.length >= (this.o.maxQueued ?? 16)) return this.fail('too many chunks in flight');
    this.nextIndex++;
    this.received += bytes.byteLength;
    this.queue.push(bytes);
    this.notify();
  }

  end(count: number): void {
    if (this.closed) return;
    if (count !== this.nextIndex) return this.fail(`${count} chunks announced, ${this.nextIndex} received`);
    if (this.received !== this.o.expectedBytes) {
      return this.fail(`${this.received} bytes received, ${this.o.expectedBytes} declared`);
    }
    this.ended = true;
    this.notify();
  }

  abort(reason = 'the transfer was cancelled'): void {
    if (!this.closed) this.fail(reason);
  }

  private fail(reason: string): void {
    this.error = new ChunkStreamError(reason);
    this.queue.length = 0;
    this.notify();
  }

  private notify(): void {
    const w = this.wake;
    this.wake = undefined;
    w?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
    if (this.iterating) throw new ChunkStreamError('a chunk stream can be read once');
    this.iterating = true;
    let index = 0;
    for (;;) {
      if (this.error) throw this.error;
      const chunk = this.queue.shift();
      if (chunk) {
        yield chunk;
        // Resumed: the consumer wrote the chunk and wants the next one.
        if (this.error) throw this.error;
        this.o.onWritten?.(index++);
        continue;
      }
      if (this.ended) return;
      await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }
}
