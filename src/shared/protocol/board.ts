// Board webview protocol (S-10): the typed crossing between the extension
// (src/ui/webviews/boardPanel.ts) and the board webview (webview-ui/src/board).
// Separate from chat.ts. Both sides validate what they receive. No vscode import.
//
// The host pushes a whole BoardModel on every relevant catalog change (built
// from front-matter only). S-11 adds filter/live fields, S-12 handles `open`.

import { z } from 'zod';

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
  /** Card click (hook for S-12's detail panel). */
  z.strictObject({ type: z.literal('open'), itemId: id }),
]);
export type BoardWebviewToHost = z.infer<typeof boardWebviewToHostSchema>;

// ---- extension → webview ----------------------------------------------------

export const boardHostToWebviewSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('model'), model: boardModelSchema }),
  /** Outcome of a `move`. On failure the card snaps back and `error` is shown. */
  z.strictObject({
    type: z.literal('moveResult'),
    requestId: z.number().int(),
    ok: z.boolean(),
    error: z.string().optional(),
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
