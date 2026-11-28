// Work item detail panel protocol (S-12): the typed crossing between the
// extension (src/ui/webviews/itemPanel.ts) and the item webview
// (webview-ui/src/item). Separate from chat.ts and board.ts. Both sides
// validate what they receive. No vscode import.
//
// The host pushes a whole ItemView whenever the item, its sessions, its
// files (item.md body, context/, handoff.md) or the live status change.
// The view has one field per panel section, so later slices append:
// S-13 context-file actions and pins (done), S-14 drop (done), S-26 handoff
// (done: `handoff` without front-matter, `continue`) and files touched
// across sessions (`filesTouched`, `openTouchedFile`).
//
// Drop (S-14). A drop from VS Code's Explorer carries URIs (`dropUris`); the
// host copies from disk like "Add Files…". A drop from the OS carries File
// objects, which only the webview can read, so their bytes are streamed:
//   webview: dropFiles [{transferId, name, size}]   (host asks about > 50 MB)
//   host:    dropAccept {transferId} | dropDone {transferId, ok: false}
//   webview: dropChunk {transferId, index, data} …  (≤ DROP_WINDOW unacked)
//   host:    dropAck {transferId, index}            (chunk written)
//   webview: dropEnd {transferId, count} | dropAbort {transferId}
//   host:    dropDone {transferId, ok, name?}
// Chunks are DROP_CHUNK_BYTES, base64 in a string. VS Code (≥ 1.57) can
// also transfer ArrayBuffers through postMessage, but how they arrive on the
// host (ArrayBuffer, Uint8Array or a serialized object) is not documented
// as stable; a base64 string validates with zod and costs ~33 % more bytes,
// which is fine for context files. The host turns the chunks into the
// async iterable of contextRepo.addContextBytes (core/vault/chunkStream.ts):
// a transfer that is aborted, out of order, short, or cut off by closing or
// hiding the panel leaves no file.

import { z } from 'zod';

const id = z.string().min(1).max(500);
const hex = z.string().regex(/^#[0-9a-fA-F]{3,8}$/);
/** Absolute path of a session file of this item (the host checks it belongs to the item). */
const filePath = z.string().min(1).max(4096);

// ---- model -------------------------------------------------------------------

export const itemLabelSchema = z.strictObject({ name: z.string(), color: hex.optional() });

export const itemContextFileSchema = z.strictObject({
  /** File name inside `context/`. */
  name: z.string(),
  /** Size in bytes. */
  size: z.number().int().nonnegative(),
  /** True when `vault:context/<name>` is in the item's `pinned[]` (S-13). */
  pinned: z.boolean().optional(),
});
export type ItemContextFile = z.infer<typeof itemContextFileSchema>;

/** A `pinned[]` entry (S-13): `vault:context/<file>` or `repo:<repo-name>/<path>`. */
const pin = z.string().min(1).max(4096);

/** Raw bytes per dropped-file chunk (S-14). */
export const DROP_CHUNK_BYTES = 256 * 1024;
/** Chunks the webview sends before waiting for an ack (S-14). */
export const DROP_WINDOW = 4;
const transferId = z.string().min(1).max(100);
const base64Chunk = z.string().max(Math.ceil(DROP_CHUNK_BYTES / 3) * 4);

export const itemPinSchema = z.strictObject({
  /** The entry as stored in `item.md`. */
  pin,
  /** Display path without the prefix. */
  label: z.string(),
  /** The file does not exist (deleted, repo not in the project, invalid entry). */
  missing: z.boolean(),
});
export type ItemPin = z.infer<typeof itemPinSchema>;

export const itemSessionSchema = z.strictObject({
  file: filePath,
  title: z.string(),
  provider: z.string().optional(),
  model: z.string().optional(),
  /** Front-matter `status` (idle, done, error, …). */
  status: z.string(),
  /** ISO timestamp of the last update. */
  updated: z.string(),
  /** Live status from any window (S-21); absent when idle. */
  live: z.enum(['running', 'needs-input']).optional(),
});
export type ItemSession = z.infer<typeof itemSessionSchema>;

/** A session that touched a file (S-26). */
export const itemTouchedBySchema = z.strictObject({ file: filePath, title: z.string() });

/** One file touched by any session of the item (S-26), listed once. */
export const itemTouchedFileSchema = z.strictObject({
  /** Shown: relative to the item's worktree / repo, else absolute. */
  label: z.string(),
  /** Absolute path; absent when it can't be resolved (no repo). Sent back by `openTouchedFile`. */
  path: filePath.optional(),
  /** Sessions that touched it, newest first; the first one's diff opens. */
  sessions: z.array(itemTouchedBySchema).min(1),
});
export type ItemTouchedFile = z.infer<typeof itemTouchedFileSchema>;

export const itemViewSchema = z.strictObject({
  /** Item id `<projectSlug>/<folder>`. */
  id,
  projectName: z.string(),
  /** Project color (hex for the current theme kind). */
  color: hex.optional(),
  key: z.string().optional(),
  title: z.string(),
  phase: z.string().optional(),
  labels: z.array(itemLabelSchema),
  archived: z.boolean(),
  /** Why `item.md` could not be read cleanly (invalid front-matter etc.). */
  warning: z.string().optional(),
  // ---- sections (one field each) ----
  /** Markdown body of `item.md` (rendered with html: false). */
  notes: z.string(),
  branch: z.string().optional(),
  worktree: z.string().optional(),
  /** Files directly inside `context/`, sorted by name. */
  contextFiles: z.array(itemContextFileSchema),
  /** `pinned[]` in pin order, with missing ones flagged (S-13). */
  pins: z.array(itemPinSchema),
  /** Non-archived sessions, newest first. */
  sessions: z.array(itemSessionSchema),
  /** Markdown of `handoff.md` without its front-matter; absent when there is none ("No handoff yet"). */
  handoff: z.string().optional(),
  /** S-26: files touched across all sessions of the item, sorted by label. */
  filesTouched: z.array(itemTouchedFileSchema).max(5000).optional(),
});
export type ItemView = z.infer<typeof itemViewSchema>;

// ---- webview → extension ----------------------------------------------------

export const itemWebviewToHostSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ready') }),
  /** Session row clicked: open it in the chat panel. */
  z.strictObject({ type: z.literal('openSession'), file: filePath }),
  /**
   * S-26 "Continue": with a `handoff.md`, a new session seeded with it;
   * without, the item's last session resumes.
   */
  z.strictObject({ type: z.literal('continue') }),
  /** "New Session" in the Sessions section: start a chat in this item. */
  z.strictObject({ type: z.literal('newSession') }),
  /** S-26: a files-touched row clicked; the host checks the path is listed and opens the latest session's diff. */
  z.strictObject({ type: z.literal('openTouchedFile'), path: filePath }),
  /** "Edit Notes": open `item.md` in a text editor. */
  z.strictObject({ type: z.literal('editNotes') }),
  /** Code block toolbar in the rendered notes (same as chat). */
  z.strictObject({ type: z.literal('copyCode'), code: z.string() }),
  z.strictObject({ type: z.literal('insertCode'), code: z.string() }),
  /** "Add Files…" (S-13): the host opens a file dialog and copies into `context/`. */
  z.strictObject({ type: z.literal('addFiles') }),
  /** Pin a file of `context/` (S-13); the host checks it is listed. */
  z.strictObject({ type: z.literal('pinContextFile'), name: z.string().min(1).max(500) }),
  /** Remove an entry from `pinned[]` (S-13). */
  z.strictObject({ type: z.literal('unpin'), pin }),
  /** Drop from VS Code's Explorer (S-14): resource URIs; the host copies the `file:` ones. */
  z.strictObject({ type: z.literal('dropUris'), uris: z.array(z.string().min(1).max(8192)).min(1).max(1000) }),
  /** Drop from the OS (S-14): the files the webview will stream once accepted. */
  z.strictObject({
    type: z.literal('dropFiles'),
    files: z
      .array(
        z.strictObject({
          transferId,
          name: z.string().min(1).max(1000),
          size: z.number().int().nonnegative(),
        }),
      )
      .min(1)
      .max(1000),
  }),
  z.strictObject({
    type: z.literal('dropChunk'),
    transferId,
    index: z.number().int().nonnegative(),
    /** Base64 of at most DROP_CHUNK_BYTES bytes. */
    data: base64Chunk,
  }),
  /** All `count` chunks sent. */
  z.strictObject({ type: z.literal('dropEnd'), transferId, count: z.number().int().nonnegative() }),
  /** The webview could not read the file: discard it. */
  z.strictObject({ type: z.literal('dropAbort'), transferId }),
]);
export type ItemWebviewToHost = z.infer<typeof itemWebviewToHostSchema>;

// ---- extension → webview ----------------------------------------------------

export const itemHostToWebviewSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('view'), view: itemViewSchema }),
  /** The work item is no longer in the vault (deleted, moved). */
  z.strictObject({ type: z.literal('gone') }),
  /** Start streaming this dropped file (S-14). */
  z.strictObject({ type: z.literal('dropAccept'), transferId }),
  /** Chunk `index` was written; the webview may send more. */
  z.strictObject({ type: z.literal('dropAck'), transferId, index: z.number().int().nonnegative() }),
  /** Transfer finished: `ok` with the name in `context/`, or refused / failed (stop sending). */
  z.strictObject({ type: z.literal('dropDone'), transferId, ok: z.boolean(), name: z.string().optional() }),
]);
export type ItemHostToWebview = z.infer<typeof itemHostToWebviewSchema>;

// ---- guards ------------------------------------------------------------------

export type ParseResult<T> = { ok: true; message: T } | { ok: false; error: string };

function guard<T>(schema: z.ZodType<T>, raw: unknown): ParseResult<T> {
  const r = schema.safeParse(raw);
  return r.success ? { ok: true, message: r.data } : { ok: false, error: z.prettifyError(r.error) };
}

/** Validates a message from the item webview. Never throws. */
export const parseItemWebviewMessage = (raw: unknown): ParseResult<ItemWebviewToHost> =>
  guard(itemWebviewToHostSchema, raw);

/** Validates a message from the extension, inside the item webview. Never throws. */
export const parseItemHostMessage = (raw: unknown): ParseResult<ItemHostToWebview> =>
  guard(itemHostToWebviewSchema, raw);
