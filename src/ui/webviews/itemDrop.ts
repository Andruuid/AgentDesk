// Files dropped from the OS onto the detail panel (S-14), host side: one
// ChunkStream per transfer, fed by the webview's dropChunk messages and
// written by ItemContextActions.addBytes (contextRepo.addContextBytes).
// Protocol and flow control: shared/protocol/item.ts.
//
// A transfer ends complete or absent: it is aborted (and the temp file
// removed) on dropAbort, after IDLE_MS without a message, when the panel is
// hidden (its webview is torn down, retainContextWhenHidden is off), when
// the webview reloads, and when the panel closes. No vscode import needed.

import { ChunkStream } from '../../core/vault/chunkStream';
import type { ItemHostToWebview, ItemWebviewToHost } from '../../shared/protocol/item';
import type { ItemContextActions } from '../features/contextFiles';

const IDLE_MS = 30_000;

type DropFiles = Extract<ItemWebviewToHost, { type: 'dropFiles' }>['files'];

interface Transfer {
  readonly stream: ChunkStream;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export interface ItemDropOptions {
  readonly itemId: string;
  readonly actions: Pick<ItemContextActions, 'acceptDrops' | 'addBytes'>;
  post(message: ItemHostToWebview): void;
  readonly log: { warn(message: string): void };
}

export class ItemDropReceiver {
  private readonly transfers = new Map<string, Transfer>();
  private disposed = false;

  constructor(private readonly o: ItemDropOptions) {}

  /** dropFiles: ask (large files), then accept or refuse each. */
  async files(files: DropFiles): Promise<void> {
    const fresh = files.filter((f) => !this.transfers.has(f.transferId));
    const accepted = await this.o.actions.acceptDrops(this.o.itemId, fresh);
    for (const [i, f] of fresh.entries()) {
      if (accepted[i] && !this.disposed) this.start(f.transferId, f.name, f.size);
      else this.o.post({ type: 'dropDone', transferId: f.transferId, ok: false });
    }
  }

  chunk(transferId: string, index: number, data: string): void {
    const t = this.transfers.get(transferId);
    if (!t) return;
    this.touch(transferId, t);
    t.stream.push(index, Buffer.from(data, 'base64'));
  }

  end(transferId: string, count: number): void {
    const t = this.transfers.get(transferId);
    if (!t) return;
    this.touch(transferId, t);
    t.stream.end(count);
  }

  abort(transferId: string, reason = 'the transfer was cancelled'): void {
    this.transfers.get(transferId)?.stream.abort(reason);
  }

  abortAll(reason: string): void {
    for (const t of this.transfers.values()) t.stream.abort(reason);
  }

  dispose(): void {
    this.disposed = true;
    this.abortAll('the panel was closed');
  }

  private start(transferId: string, name: string, size: number): void {
    const stream = new ChunkStream({
      expectedBytes: size,
      onWritten: (index) => {
        const t = this.transfers.get(transferId);
        if (t) this.touch(transferId, t);
        this.o.post({ type: 'dropAck', transferId, index });
      },
    });
    const t: Transfer = { stream, timer: undefined };
    this.transfers.set(transferId, t);
    this.touch(transferId, t);
    void this.o.actions
      .addBytes(this.o.itemId, name, stream)
      .catch(() => undefined)
      .then((saved) => {
        stream.abort(); // no-op when complete; stops a refused transfer
        if (t.timer) clearTimeout(t.timer);
        this.transfers.delete(transferId);
        this.o.post({ type: 'dropDone', transferId, ok: saved !== undefined, name: saved });
      });
    this.o.post({ type: 'dropAccept', transferId });
  }

  private touch(transferId: string, t: Transfer): void {
    if (t.timer) clearTimeout(t.timer);
    t.timer = setTimeout(() => {
      this.o.log.warn(`Drop: no data for ${IDLE_MS / 1000} s, transfer ${transferId} discarded`);
      t.stream.abort('the transfer stalled');
    }, IDLE_MS);
  }
}
