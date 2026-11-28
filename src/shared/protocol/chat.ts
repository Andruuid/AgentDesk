// Chat webview protocol (S-05): the one typed crossing between the extension
// (src/**) and the chat webview (webview-ui/src/chat). Both sides validate
// what they receive with these zod schemas. No vscode import.

import { z } from 'zod';
import type { AgentEvent } from '../../providers/types';

const MAX_PROMPT = 200_000;
const noticeLevel = z.enum(['info', 'warning', 'error']);
const MAX_CODE = 2_000_000;
const MAX_ID = 500;

// ---- webview → extension ----------------------------------------------------

export const webviewToHostSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ready') }),
  z.strictObject({
    type: z.literal('send'),
    text: z
      .string()
      .max(MAX_PROMPT)
      .refine((s) => s.trim().length > 0, 'Message is empty.'),
  }),
  /** Stop: cancels the running turn; the partial text stays. */
  z.strictObject({ type: z.literal('abort') }),
  /** Code block "Insert at Cursor" (S-18): into the last active text editor. */
  z.strictObject({ type: z.literal('insertCode'), code: z.string().max(MAX_CODE) }),
  /** Code block "Copy" (S-18): through vscode.env.clipboard. */
  z.strictObject({ type: z.literal('copyCode'), code: z.string().max(MAX_CODE) }),
  /** Model picker (S-20): the next message uses this model id. */
  z.strictObject({ type: z.literal('setModel'), model: z.string().min(1).max(MAX_ID) }),
  /** "Make project default" (S-20): writes `defaultModel` to the session's project.md. */
  z.strictObject({ type: z.literal('setDefaultModel'), model: z.string().min(1).max(MAX_ID) }),
]);
export type WebviewToHost = z.infer<typeof webviewToHostSchema>;

// ---- extension → webview ----------------------------------------------------

/** The AgentEvents the chat webview renders. S-22/S-23 add tool, permission and file events. */
export const streamEventSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('turnStart'), turnId: z.string() }),
  z.strictObject({ type: z.literal('textDelta'), messageId: z.string(), text: z.string() }),
  z.strictObject({ type: z.literal('message'), messageId: z.string(), text: z.string() }),
  z.strictObject({
    type: z.literal('done'),
    reason: z.enum(['completed', 'aborted', 'maxTurns']),
    text: z.string().optional(),
  }),
  z.strictObject({
    type: z.literal('error'),
    code: z.enum(['auth', 'modelNotFound', 'rateLimit', 'billing', 'network', 'unknown']),
    message: z.string(),
    retryable: z.boolean(),
  }),
  /** A transcript notice from the provider, e.g. older turns left out (S-19). */
  z.strictObject({ type: z.literal('notice'), level: noticeLevel, text: z.string(), code: z.string().optional() }),
]);
export type StreamEvent = z.infer<typeof streamEventSchema>;
export type StreamEventType = StreamEvent['type'];
export const STREAM_EVENT_TYPES: ReadonlySet<string> = new Set<StreamEventType>([
  'turnStart',
  'textDelta',
  'message',
  'done',
  'error',
  'notice',
]);

/** One saved turn shown when a session opens (S-19). */
export const historyItemSchema = z.strictObject({
  role: z.enum(['user', 'assistant', 'notice']),
  text: z.string(),
  level: noticeLevel.optional(),
});
export type HistoryItem = z.infer<typeof historyItemSchema>;

/** Theme-dependent hex colors of a palette color (projectColors.ts PALETTE_DEFAULTS). */
const paletteColorsSchema = z.strictObject({
  light: z.string(),
  dark: z.string(),
  highContrast: z.string(),
  highContrastLight: z.string(),
});

/** What the chat header shows besides title and provider (S-20). All parts optional: an Inbox session has none. */
export const chatHeaderSchema = z.strictObject({
  project: z
    .strictObject({
      name: z.string(),
      /** An emoji icon, shown before the name; codicon ids are not sent (no codicon font in the webview). */
      emoji: z.string().optional(),
      colors: paletteColorsSchema.optional(),
    })
    .optional(),
  item: z.strictObject({ key: z.string().optional(), title: z.string() }).optional(),
  phase: z.string().optional(),
});
export type ChatHeaderInfo = z.infer<typeof chatHeaderSchema>;

export const modelOptionSchema = z.strictObject({ id: z.string(), label: z.string() });
export type ModelOption = z.infer<typeof modelOptionSchema>;

export const hostToWebviewSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('init'),
    sessionId: z.string(),
    providerLabel: z.string(),
    /** Session title for the header (S-19). */
    title: z.string().optional(),
    /** Saved turns of a reopened session, oldest first (S-19). */
    history: z.array(historyItemSchema).optional(),
    /** No input: the file is broken or no provider can resume it (S-19). */
    readOnly: z.boolean().optional(),
  }),
  /** The session got a new title (auto-title or rename, S-19). */
  z.strictObject({ type: z.literal('title'), title: z.string() }),
  /** One batch of stream events, at most every 50 ms while text streams. */
  z.strictObject({ type: z.literal('stream'), events: z.array(streamEventSchema) }),
  /** A line shown in the chat, e.g. "No editor is open" or a provider fallback (S-18). */
  z.strictObject({ type: z.literal('notice'), level: noticeLevel, text: z.string() }),
  /** Project, item and phase for the header (S-20); re-sent when the item or project changes. */
  z.strictObject({ type: z.literal('header'), header: chatHeaderSchema }),
  /**
   * The model picker (S-20). `models` empty = the provider lists none (no
   * picker, `current` shown as text). `projectDefault` is the project's
   * `defaultModel`; `canSetDefault` false for Inbox sessions.
   */
  z.strictObject({
    type: z.literal('models'),
    models: z.array(modelOptionSchema),
    current: z.string().optional(),
    projectDefault: z.string().optional(),
    canSetDefault: z.boolean(),
  }),
]);
export type HostToWebview = z.infer<typeof hostToWebviewSchema>;

// Compile-time link to providers/types.ts: each StreamEvent is the AgentEvent of the same type.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const _streamMatchesAgent: Same<StreamEvent, Extract<AgentEvent, { type: StreamEventType }>> = true;
void _streamMatchesAgent;

export function isStreamEvent(e: AgentEvent): e is Extract<AgentEvent, { type: StreamEventType }> {
  return STREAM_EVENT_TYPES.has(e.type);
}

// ---- guards ------------------------------------------------------------------

export type ParseResult<T> = { ok: true; message: T } | { ok: false; error: string };

function guard<T>(schema: z.ZodType<T>, raw: unknown): ParseResult<T> {
  const r = schema.safeParse(raw);
  return r.success ? { ok: true, message: r.data } : { ok: false, error: z.prettifyError(r.error) };
}

/** Validates a message from the chat webview. Never throws. */
export const parseWebviewMessage = (raw: unknown): ParseResult<WebviewToHost> => guard(webviewToHostSchema, raw);

/** Validates a message from the extension, inside the webview. Never throws. */
export const parseHostMessage = (raw: unknown): ParseResult<HostToWebview> => guard(hostToWebviewSchema, raw);
