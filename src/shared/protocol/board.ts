// Board webview protocol (S-10): the typed crossing between the extension
// (src/ui/webviews/boardPanel.ts) and the board webview (webview-ui/src/board).
// Separate from chat.ts. Both sides validate what they receive. No vscode import.
//
// The host pushes a whole BoardModel on every relevant catalog change (built
// from front-matter only). S-11 adds branch, session count, the live dot and
// the review hint to cards, and the persisted filter (the webview filters
// locally with src/shared/boardFilter.ts). S-12 handles `open` (item details).
// A card click posts `openChat`: the host reveals or opens the item's most
// recent session, else starts one; the card menu also has `newSession`.

import { z } from 'zod';
import { boardFilterSchema } from '../boardFilter';

const id = z.string().min(1).max(500);
const hex = z.string().regex(/^#[0-9a-fA-F]{3,8}$/);

// ---- model -------------------------------------------------------------------

export const boardLabelSchema = z.strictObject({ name: z.string(), color: hex.optional() });
export type BoardLabel = z.infer<typeof boardLabelSchema>;

export const boardCardSchema = z.strictObject({
  /** Item id `<projectSlug>/<folder>`. */
  id,
  projectSlug: z.string(),
  projectName: z.string(),
  /** Project color stripe (hex for the current theme kind); none = neutral. */
  color: hex.optional(),
  key: z.string().optional(),
  title: z.string(),
  labels: z.array(boardLabelSchema),
  /** Front-matter `branch`. */
  branch: z.string().optional(),
  /** Non-archived sessions of the item. */
  sessionCount: z.number().int().nonnegative(),
  /** Live dot: `needs-input` wins over `running`; absent when all sessions are idle. */
  live: z.enum(['running', 'needs-input']).optional(),
  /** "Move to <phaseName>?" hint (phaseHint.ts); clicking it sends `move` to `columnId`. */
  suggest: z.strictObject({ columnId: id, phaseName: z.string() }).optional(),
  /** S-16: an archived item (only with "Show archived"): greyed, not draggable, has Restore. */
  archived: z.literal(true).optional(),
});
export type BoardCard = z.infer<typeof boardCardSchema>;

export const boardColumnSchema = z.strictObject({
  /** Phase id for configured phases; `unknown:<value>` for trailing unknown-phase columns. */
  id,
  name: z.string(),
  color: hex.optional(),
  /**
   * True for a trailing column holding items whose `phase` matches no
   * configured phase (or is missing). Cards can be dragged out of it, not into it.
   */
  unknown: z.boolean(),
  /** True for the finished (Complete) phase column; its cards hide unless the filter's `showDone` is on. */
  done: z.boolean(),
  cards: z.array(boardCardSchema),
});
export type BoardColumn = z.infer<typeof boardColumnSchema>;

export const boardModelSchema = z.strictObject({ columns: z.array(boardColumnSchema) });
export type BoardModel = z.infer<typeof boardModelSchema>;

// ---- webview → extension ----------------------------------------------------

export const boardWebviewToHostSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ready') }),
  /** A card dropped on another column: write its phase. Answered by `moveResult`. */
  z.strictObject({ type: z.literal('move'), requestId: z.number().int(), itemId: id, columnId: id }),
  /** "Item details…" in the card menu (S-12's detail panel; also a click on an archived card). */
  z.strictObject({ type: z.literal('open'), itemId: id }),
  /** Card click / Enter: reveal or open the item's most recent session, else start a new one. */
  z.strictObject({ type: z.literal('openChat'), itemId: id }),
  /** "New session" in the card menu: `agentdesk.newSession` for the item. */
  z.strictObject({ type: z.literal('newSession'), itemId: id }),
  /** The filter bar changed: the host persists it (workspaceState) for the next open. */
  z.strictObject({ type: z.literal('filter'), filter: boardFilterSchema }),
  /**
   * S-16: the search box (debounced in the webview). The host answers with
   * `searchResult` (same requestId): the ids of the matching work items.
   */
  z.strictObject({ type: z.literal('search'), requestId: z.number().int(), query: z.string().max(500) }),
  /** S-16: Restore on an archived card (`agentdesk.restore` with the item id). */
  z.strictObject({ type: z.literal('restore'), itemId: id }),
]);
export type BoardWebviewToHost = z.infer<typeof boardWebviewToHostSchema>;

// ---- extension → webview ----------------------------------------------------

export const boardHostToWebviewSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('model'), model: boardModelSchema }),
  /** The persisted filter, sent once after `ready` (before the first model). */
  z.strictObject({ type: z.literal('filter'), filter: boardFilterSchema }),
  /** Outcome of a `move`. On failure the card snaps back and `error` is shown. */
  z.strictObject({
    type: z.literal('moveResult'),
    requestId: z.number().int(),
    ok: z.boolean(),
    error: z.string().optional(),
  }),
  /**
   * S-16: answer to `search` (also re-sent with the same requestId when the
   * catalog changes). `itemIds`: work items that match directly or through a
   * session or context file. `notReady`: the index could not be asked, so
   * only titles, keys, labels and other metadata were matched.
   */
  z.strictObject({
    type: z.literal('searchResult'),
    requestId: z.number().int(),
    query: z.string(),
    itemIds: z.array(id),
    notReady: z.boolean(),
  }),
]);
export type BoardHostToWebview = z.infer<typeof boardHostToWebviewSchema>;

// ---- guards ------------------------------------------------------------------

export type ParseResult<T> = { ok: true; message: T } | { ok: false; error: string };

function guard<T>(schema: z.ZodType<T>, raw: unknown): ParseResult<T> {
  const r = schema.safeParse(raw);
  return r.success ? { ok: true, message: r.data } : { ok: false, error: z.prettifyError(r.error) };
}

/** Validates a message from the board webview. Never throws. */
export const parseBoardWebviewMessage = (raw: unknown): ParseResult<BoardWebviewToHost> =>
  guard(boardWebviewToHostSchema, raw);

/** Validates a message from the extension, inside the board webview. Never throws. */
export const parseBoardHostMessage = (raw: unknown): ParseResult<BoardHostToWebview> =>
  guard(boardHostToWebviewSchema, raw);
