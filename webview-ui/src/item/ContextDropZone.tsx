// Drop files onto the detail panel (S-14). Wraps the panel; a drop copies
// into the item's `context/` through the host's "Add Files…" path.
//
// - VS Code's Explorer: the drag carries resource URIs
//   (`application/vnd.code.uri-list`, `text/uri-list` or VS Code's
//   `resourceurls` JSON) → `dropUris`; the host copies from disk.
// - The OS (Windows Explorer, Finder): the drag carries File objects that
//   only the webview can read → streamed with DropUploader (protocol and
//   flow control: src/shared/protocol/item.ts).
// VS Code's editor area takes drops itself (to open the file) unless Shift
// is held, so while a drag hovers the panel shows "Hold Shift to drop".

import { type DragEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import {
  DROP_CHUNK_BYTES,
  DROP_WINDOW,
  type ItemHostToWebview,
  type ItemWebviewToHost,
  parseItemHostMessage,
} from '../../../src/shared/protocol/item';

type Post = (message: ItemWebviewToHost) => void;
type DropHostMessage = Extract<ItemHostToWebview, { type: 'dropAccept' | 'dropAck' | 'dropDone' }>;

const URI_TYPES = ['application/vnd.code.uri-list', 'text/uri-list'];

/** URIs of a `text/uri-list` (one per line, `#` comments). */
export function parseUriList(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
}

/** Resource URIs of a drag from VS Code's Explorer; [] for none. */
export function droppedUris(dt: Pick<DataTransfer, 'getData'>): string[] {
  for (const t of URI_TYPES) {
    const uris = parseUriList(dt.getData(t) || '');
    if (uris.length) return uris;
  }
  try {
    const parsed: unknown = JSON.parse(dt.getData('resourceurls') || '[]');
    return Array.isArray(parsed) ? parsed.filter((u): u is string => typeof u === 'string' && u.length > 0) : [];
  } catch {
    return [];
  }
}

function carriesFiles(dt: DataTransfer | null): boolean {
  const types = [...(dt?.types ?? [])].map((t) => t.toLowerCase());
  return types.some((t) => t === 'files' || t === 'resourceurls' || URI_TYPES.includes(t));
}

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

interface Transfer {
  readonly file: File;
  /** Highest chunk index the host has written. */
  acked: number;
  accepted?: boolean;
  done?: { ok: boolean; name?: string };
  wake?: () => void;
}

export interface UploadProgress {
  name: string;
  sent: number;
  size: number;
}

/**
 * Streams dropped File objects to the host, one file at a time, at most
 * DROP_WINDOW chunks ahead of the host's acks. Feed it the host's drop
 * messages with `receive`.
 */
export class DropUploader {
  private readonly transfers = new Map<string, Transfer>();
  private seq = 0;

  constructor(
    private readonly post: Post,
    private readonly onProgress: (p: UploadProgress | undefined) => void = () => undefined,
  ) {}

  receive(msg: DropHostMessage): void {
    const t = this.transfers.get(msg.transferId);
    if (!t) return;
    if (msg.type === 'dropAccept') t.accepted = true;
    else if (msg.type === 'dropAck') t.acked = Math.max(t.acked, msg.index);
    else {
      t.done = { ok: msg.ok, name: msg.name };
      if (t.accepted === undefined) t.accepted = false;
    }
    const w = t.wake;
    t.wake = undefined;
    w?.();
  }

  /** Sends `files`; resolves with the names saved in `context/`. */
  async upload(files: readonly File[]): Promise<string[]> {
    const ids = files.map(() => `${Date.now().toString(36)}-${++this.seq}`);
    files.forEach((file, i) => this.transfers.set(ids[i]!, { file, acked: -1 }));
    this.post({
      type: 'dropFiles',
      files: files.map((f, i) => ({ transferId: ids[i]!, name: f.name, size: f.size })),
    });
    const saved: string[] = [];
    try {
      for (const id of ids) {
        const name = await this.send(id, this.transfers.get(id)!);
        if (name) saved.push(name);
      }
    } finally {
      for (const id of ids) this.transfers.delete(id);
      this.onProgress(undefined);
    }
    return saved;
  }

  private async send(transferId: string, t: Transfer): Promise<string | undefined> {
    await this.until(t, () => t.accepted !== undefined);
    if (!t.accepted) return undefined;
    const { file } = t;
    const count = Math.ceil(file.size / DROP_CHUNK_BYTES);
    for (let index = 0; index < count; index++) {
      await this.until(t, () => t.done !== undefined || index - t.acked <= DROP_WINDOW);
      if (t.done) return t.done.ok ? t.done.name : undefined; // the host stopped it
      let data: string;
      try {
        const start = index * DROP_CHUNK_BYTES;
        data = toBase64(await file.slice(start, start + DROP_CHUNK_BYTES).arrayBuffer());
      } catch (err) {
        console.warn(`AgentDesk: cannot read ${file.name}`, err);
        this.post({ type: 'dropAbort', transferId });
        return undefined;
      }
      this.post({ type: 'dropChunk', transferId, index, data });
      this.onProgress({ name: file.name, sent: Math.min(file.size, (index + 1) * DROP_CHUNK_BYTES), size: file.size });
    }
    if (!t.done) this.post({ type: 'dropEnd', transferId, count });
    await this.until(t, () => t.done !== undefined);
    return t.done!.ok ? t.done!.name : undefined;
  }

  private async until(t: Transfer, ready: () => boolean): Promise<void> {
    while (!ready()) await new Promise<void>((resolve) => (t.wake = resolve));
  }
}

export function ContextDropZone({ post, children }: { post: Post; children: ReactNode }) {
  const [hover, setHover] = useState(false);
  const [progress, setProgress] = useState<UploadProgress | undefined>();
  const depth = useRef(0);
  const uploader = useRef<DropUploader | undefined>(undefined);
  uploader.current ??= new DropUploader(post, setProgress);

  useEffect(() => {
    const onMessage = (event: MessageEvent<unknown>): void => {
      const parsed = parseItemHostMessage(event.data);
      if (!parsed.ok) return;
      const m = parsed.message;
      if (m.type === 'dropAccept' || m.type === 'dropAck' || m.type === 'dropDone') uploader.current?.receive(m);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const onDragEnter = (e: DragEvent): void => {
    if (!carriesFiles(e.dataTransfer)) return;
    e.preventDefault();
    depth.current++;
    setHover(true);
  };
  const onDragOver = (e: DragEvent): void => {
    if (!carriesFiles(e.dataTransfer)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  };
  const onDragLeave = (): void => {
    depth.current = Math.max(0, depth.current - 1);
    if (!depth.current) setHover(false);
  };
  const onDrop = (e: DragEvent): void => {
    e.preventDefault();
    depth.current = 0;
    setHover(false);
    const dt = e.dataTransfer;
    if (!dt) return;
    const files = [...(dt.files ?? [])];
    if (files.length) {
      void uploader.current!.upload(files);
      return;
    }
    const uris = droppedUris(dt);
    if (uris.length) post({ type: 'dropUris', uris });
  };

  return (
    <div
      className={`drop-zone${hover ? ' drop-hover' : ''}`}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {children}
      {hover && (
        <div className="drop-hint" role="status">
          <strong>Drop to add to Context Files</strong>
          <span>Hold Shift to drop</span>
        </div>
      )}
      {progress && (
        <div className="drop-progress" role="status">
          Copying {progress.name}… {progress.size ? Math.round((progress.sent / progress.size) * 100) : 100}%
        </div>
      )}
    </div>
  );
}
