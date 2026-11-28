// Mentions (S-25): the chat module behind `@file` and `#context` in the
// chat input. No vscode import: the file search comes in as `listFiles`
// (ui/chat/fileSearch.ts implements it with vscode.workspace.findFiles).
//
// Suggestions: the webview sends `mentionQuery {kind, text, requestId}` on
// every keystroke after `@` / `#`. Queries are debounced (MENTION_DEBOUNCE_MS);
// a newer query cancels the older one, whose answer is never posted.
// - `@`: the files under the session cwd (a repo or worktree, which need
//   not be a workspace folder). The list is searched once per cwd and kept
//   FILE_LIST_TTL_MS for all panels of the window, then ranked in memory
//   (core/context/mentionSearch.ts) on each keystroke, so typing stays fast.
//   The first search starts when the panel loads (`onReady`).
// - `#`: the files in the session's work item `context/` folder
//   (contextRepo.listContextEntries). An Inbox session answers "No work item".
// Files that can't be attached (PDFs, binaries) are listed but disabled with
// "… not attachable yet".
//
// Attaching: `attachments(mentions)` runs when a message with mentions is
// sent. Every path goes through a PathPolicy (S-22): `@` paths must be
// inside the cwd or the item's `context/`, `#` paths inside `context/`, so a
// mention can never read elsewhere. At most ATTACHMENT_MAX_BYTES + 1 bytes
// are read; the block (core/context/attachments.ts) says when the file was
// cut. A file that can't be attached is left out with a chat notice.

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { PathPolicy } from '../../core/agent/pathPolicy';
import {
  ATTACHMENT_MAX_BYTES,
  attachmentName,
  buildAttachment,
  formatKb,
  notAttachableReason,
} from '../../core/context/attachments';
import { rankMentions } from '../../core/context/mentionSearch';
import { contextDir, listContextEntries } from '../../core/vault/contextRepo';
import { pathKey } from '../../core/vault/sessionRepo';
import type { Attachment } from '../../providers/types';
import type { HostToWebview, Mention, MentionItem } from '../../shared/protocol/chat';
import type { ChatModule, ModuleMessage } from './chatController';

export const MENTION_DEBOUNCE_MS = 40;
/** How long one cwd's file list is reused before it is searched again. */
export const FILE_LIST_TTL_MS = 30_000;
export const NO_WORK_ITEM = 'No work item';
export const NO_CONTEXT_FILES = 'This work item has no context files.';

/** All files under `cwd`, relative to it with forward slashes (node_modules and .git excluded). */
export type FileLister = (cwd: string, signal: AbortSignal) => Promise<string[]>;

export interface MentionsDeps {
  /** The session's working folder; undefined = no `@` suggestions. */
  readonly cwd: string | undefined;
  /** The folder of the session's work item now (undefined = Inbox). */
  itemDir(): string | undefined;
  readonly listFiles: FileLister;
  readonly view: {
    post(msg: HostToWebview): void;
    notice(level: 'info' | 'warning' | 'error', text: string): void;
  };
  readonly log: { warn(message: string): void };
  readonly debounceMs?: number;
  readonly now?: () => number;
}

interface CachedList {
  at: number;
  files: Promise<string[]>;
  abort: AbortController;
}

/** One file list per cwd for the whole window. */
const fileLists = new Map<string, CachedList>();

/** Test hook: forget every cached file list. */
export function clearFileListCache(): void {
  for (const c of fileLists.values()) c.abort.abort();
  fileLists.clear();
}

type Query = Extract<ModuleMessage, { type: 'mentionQuery' }>;

export class MentionsModule implements ChatModule {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private current: AbortController | undefined;
  private disposed = false;

  constructor(private readonly d: MentionsDeps) {}

  onReady(): void {
    if (this.d.cwd) this.fileList(this.d.cwd).catch(() => undefined);
  }

  onWebviewMessage(msg: ModuleMessage): void {
    if (msg.type !== 'mentionQuery' || this.disposed) return;
    this.current?.abort();
    clearTimeout(this.timer);
    const ctl = new AbortController();
    this.current = ctl;
    this.timer = setTimeout(() => {
      this.answer(msg, ctl.signal).then(
        (reply) => {
          if (!ctl.signal.aborted && !this.disposed) this.d.view.post(reply);
        },
        (err: unknown) => {
          if (ctl.signal.aborted) return;
          this.d.log.warn(`Mention suggestions failed: ${err instanceof Error ? err.message : String(err)}`);
          this.d.view.post({
            type: 'mentionResults',
            requestId: msg.requestId,
            kind: msg.kind,
            items: [],
            empty: 'Files could not be listed.',
          });
        },
      );
    }, this.d.debounceMs ?? MENTION_DEBOUNCE_MS);
  }

  /** The suggestions for one query. */
  async answer(q: Pick<Query, 'kind' | 'text' | 'requestId'>, signal?: AbortSignal): Promise<HostToWebview> {
    const base = { type: 'mentionResults' as const, requestId: q.requestId, kind: q.kind };
    if (q.kind === 'context') {
      const itemDir = this.d.itemDir();
      if (!itemDir) return { ...base, items: [], empty: NO_WORK_ITEM };
      const entries = await listContextEntries(itemDir);
      if (!entries.length) return { ...base, items: [], empty: NO_CONTEXT_FILES };
      const ranked = rankMentions(
        entries.map((e) => e.path),
        q.text,
      );
      return { ...base, items: ranked.map(toItem), ...(ranked.length ? {} : { empty: 'No matching context file.' }) };
    }
    if (!this.d.cwd) return { ...base, items: [], empty: 'This session has no folder.' };
    const files = await this.fileList(this.d.cwd);
    if (signal?.aborted) return { ...base, items: [] };
    const ranked = rankMentions(files, q.text);
    return { ...base, items: ranked.map(toItem), ...(ranked.length ? {} : { empty: 'No matching file.' }) };
  }

  async attachments(mentions: readonly Mention[]): Promise<Attachment[]> {
    const itemDir = this.d.itemDir();
    const ctxDir = itemDir ? contextDir(itemDir) : undefined;
    const filePolicy = this.d.cwd
      ? new PathPolicy({ readRoots: [this.d.cwd, ...(ctxDir ? [ctxDir] : [])], writeRoots: [] })
      : undefined;
    const contextPolicy = ctxDir ? new PathPolicy({ readRoots: [ctxDir], writeRoots: [] }) : undefined;
    const seen = new Set<string>();
    const out: Attachment[] = [];
    for (const m of mentions) {
      const name = attachmentName(m.kind, m.path);
      if (seen.has(name)) continue;
      seen.add(name);
      const policy = m.kind === 'context' ? contextPolicy : filePolicy;
      if (!policy) {
        this.notAttached(name, m.kind === 'context' ? 'this session has no work item' : 'this session has no folder');
        continue;
      }
      const decision = await policy.resolve(m.path, 'read');
      if (!decision.ok) {
        this.notAttached(name, decision.reason);
        continue;
      }
      try {
        const { bytes, size } = await readHead(decision.path, ATTACHMENT_MAX_BYTES + 1);
        const built = buildAttachment({ kind: m.kind, relPath: m.path, bytes, size, path: decision.path });
        if (!built.ok) {
          this.notAttached(name, built.reason);
          continue;
        }
        if (built.truncated) {
          this.d.view.notice(
            'info',
            `${name} is ${formatKb(size)}: only the first ${formatKb(ATTACHMENT_MAX_BYTES)} were attached.`,
          );
        }
        out.push(built.attachment);
      } catch (err) {
        this.notAttached(name, err instanceof Error ? err.message : String(err));
      }
    }
    return out;
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.current?.abort();
  }

  private notAttached(name: string, reason: string): void {
    this.d.view.notice('warning', `${name} was not attached: ${reason}.`);
  }

  private fileList(cwd: string): Promise<string[]> {
    const key = pathKey(cwd);
    const now = (this.d.now ?? Date.now)();
    const cached = fileLists.get(key);
    if (cached && now - cached.at < FILE_LIST_TTL_MS) return cached.files;
    const abort = new AbortController();
    const files = this.d.listFiles(cwd, abort.signal);
    const entry: CachedList = { at: now, files, abort };
    fileLists.set(key, entry);
    // A failed search is not kept: the next query searches again.
    files.catch(() => {
      if (fileLists.get(key) === entry) fileLists.delete(key);
    });
    return files;
  }
}

function toItem(p: string): MentionItem {
  const slash = p.lastIndexOf('/');
  const reason = notAttachableReason(p);
  return {
    path: p,
    label: slash >= 0 ? p.slice(slash + 1) : p,
    ...(slash > 0 ? { detail: p.slice(0, slash) } : {}),
    ...(reason ? { disabledReason: reason } : {}),
  };
}

/** The first `max` bytes of `file` and its size. */
async function readHead(file: string, max: number): Promise<{ bytes: Uint8Array; size: number }> {
  const handle = await fs.open(file, 'r');
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw new Error('it is not a file');
    const buf = Buffer.alloc(Math.min(max, st.size));
    let read = 0;
    while (read < buf.length) {
      const { bytesRead } = await handle.read(buf, read, buf.length - read, read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    return { bytes: buf.subarray(0, read), size: st.size };
  } finally {
    await handle.close();
  }
}

/** Relative path with forward slashes, for listers. */
export function relativeSlashed(cwd: string, file: string): string {
  return path.relative(cwd, file).split(path.sep).join('/');
}
