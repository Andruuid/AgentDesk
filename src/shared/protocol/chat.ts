// Chat webview protocol (S-05): the one typed crossing between the extension
// (src/**) and the chat webview (webview-ui/src/chat). Both sides validate
// what they receive with these zod schemas. No vscode import.

import { z } from 'zod';
import type { AgentEvent } from '../../providers/types';

const MAX_PROMPT = 200_000;
const MAX_CODE = 2_000_000;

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
]);
export type StreamEvent = z.infer<typeof streamEventSchema>;
export type StreamEventType = StreamEvent['type'];
export const STREAM_EVENT_TYPES: ReadonlySet<string> = new Set<StreamEventType>([
  'turnStart',
  'textDelta',
  'message',
  'done',
  'error',
]);

export const hostToWebviewSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('init'), sessionId: z.string(), providerLabel: z.string() }),
  /** One batch of stream events, at most every 50 ms while text streams. */
  z.strictObject({ type: z.literal('stream'), events: z.array(streamEventSchema) }),
  /** A line shown in the chat, e.g. "No editor is open" or a provider fallback (S-18). */
  z.strictObject({ type: z.literal('notice'), level: z.enum(['info', 'error']), text: z.string() }),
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
