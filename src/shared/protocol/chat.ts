// Chat webview protocol (S-05): the one typed crossing between the extension
// (src/**) and the chat webview (webview-ui/src/chat). Both sides validate
// what they receive with these zod schemas. No vscode import.

import { z } from 'zod';
import type { AgentEvent } from '../../providers/types';

const MAX_PROMPT = 200_000;
const noticeLevel = z.enum(['info', 'warning', 'error']);
const MAX_CODE = 2_000_000;
const MAX_ID = 500;
/** Tool output and diffs sent to the webview are cut here (the transcript keeps everything). */
export const WEBVIEW_OUTPUT_MAX = 64 * 1024;
/** Tool input (JSON) shown in the webview is cut here. */
export const WEBVIEW_INPUT_MAX = 4 * 1024;
const toolKind = z.enum(['read', 'edit', 'shell', 'search', 'web', 'mcp', 'other']);
const permissionDecision = z.enum(['allow', 'allowAlways', 'deny']);

/** Most files attached to one message (S-25). */
export const MAX_MENTIONS = 20;
const mentionKind = z.enum(['file', 'context']);
/** The header's reasoning effort slider, lowest to highest; `default` = the provider decides. */
export const EFFORT_CHOICES = ['default', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type EffortChoice = (typeof EFFORT_CHOICES)[number];
const effortChoice = z.enum(EFFORT_CHOICES);
/** The mode picker, in Shift+Tab order (providers/modes.ts). */
export const MODE_CHOICES = ['default', 'acceptEdits', 'plan', 'bypass'] as const;
export type ModeChoice = (typeof MODE_CHOICES)[number];
const modeChoice = z.enum(MODE_CHOICES);
export const MODE_LABELS: Readonly<Record<ModeChoice, string>> = {
  default: 'Ask before edits',
  acceptEdits: 'Edit automatically',
  plan: 'Plan mode',
  bypass: 'Bypass permissions',
};
const planDecision = z.enum(['approveAcceptEdits', 'approveDefault', 'keepPlanning']);
/** Longest "Keep planning" feedback. */
export const MAX_PLAN_FEEDBACK = 20_000;
/** Providers a new session can switch between (registry ids, no test double). */
const switchableProvider = z.enum(['copilot', 'claude-code']);

/**
 * A chosen `@file` (path relative to the session cwd) or `#context` file
 * (relative to the work item's `context/`), sent with the message (S-25).
 */
export const mentionSchema = z.strictObject({ kind: mentionKind, path: z.string().min(1).max(4096) });
export type Mention = z.infer<typeof mentionSchema>;

/** One suggestion in the mention popup (S-25). */
export const mentionItemSchema = z.strictObject({
  /** Sent back as the mention's `path`. */
  path: z.string(),
  /** Shown: the file name. */
  label: z.string(),
  /** Shown dimmed: the folder. */
  detail: z.string().optional(),
  /** Set when the file can't be attached (e.g. "PDF: not attachable yet"); the item can't be chosen. */
  disabledReason: z.string().optional(),
});
export type MentionItem = z.infer<typeof mentionItemSchema>;

// ---- webview → extension ----------------------------------------------------

export const webviewToHostSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ready') }),
  z.strictObject({
    type: z.literal('send'),
    text: z
      .string()
      .max(MAX_PROMPT)
      .refine((s) => s.trim().length > 0, 'Message is empty.'),
    /** S-25: files to attach to this message. */
    mentions: z.array(mentionSchema).max(MAX_MENTIONS).optional(),
  }),
  /** S-25: the user typed `@text` (kind file) or `#text` (kind context); answered by `mentionResults`. */
  z.strictObject({
    type: z.literal('mentionQuery'),
    kind: mentionKind,
    text: z.string().max(500),
    requestId: z.number().int().nonnegative(),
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
  /** Inline permission prompt answer (S-22): Approve / Deny / Always for this session. */
  z.strictObject({
    type: z.literal('permission'),
    requestId: z.string().min(1).max(MAX_ID),
    decision: permissionDecision,
  }),
  /** Files-touched chip clicked (S-23): `file` is the chip's `id`; the host opens its diff. */
  z.strictObject({ type: z.literal('openFileTouched'), file: z.string().min(1).max(4096) }),
  /** Vault-copy notice answered (S-24): Delete File (to the trash) or Keep. `id` is the notice's id. */
  z.strictObject({
    type: z.literal('vaultCopyAction'),
    id: z.string().min(1).max(MAX_ID),
    action: z.enum(['delete', 'keep']),
  }),
  /** "Wrap Up" in the header (S-26): summary into the session and the item's handoff.md. */
  z.strictObject({ type: z.literal('wrapUp') }),
  /** Provider switch in the header: only before the first message. */
  z.strictObject({ type: z.literal('setProvider'), provider: switchableProvider }),
  /** Reasoning effort slider: applies from the next message. */
  z.strictObject({ type: z.literal('setEffort'), effort: effortChoice }),
  /** Mode picker / Shift+Tab: applies at once, mid-turn too. */
  z.strictObject({ type: z.literal('setMode'), mode: modeChoice }),
  /** The plan card's answer to a `planApproval`. */
  z.strictObject({
    type: z.literal('planAnswer'),
    requestId: z.string().min(1).max(MAX_ID),
    decision: planDecision,
    feedback: z.string().max(MAX_PLAN_FEEDBACK).optional(),
  }),
  /** ★ next to the model picker: adds / removes the model from `agentdesk.favoriteModels`. */
  z.strictObject({ type: z.literal('toggleFavorite'), model: z.string().min(1).max(MAX_ID) }),
]);
export type WebviewToHost = z.infer<typeof webviewToHostSchema>;

// ---- extension → webview ----------------------------------------------------

/** The AgentEvents the chat webview renders. S-22: tool and permission events; S-23 adds file events. */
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
  z.strictObject({
    type: z.literal('toolCall'),
    callId: z.string(),
    tool: z.string(),
    kind: toolKind,
    title: z.string(),
    input: z.unknown(),
  }),
  z.strictObject({
    type: z.literal('toolOutput'),
    callId: z.string(),
    stream: z.enum(['stdout', 'stderr']),
    text: z.string(),
  }),
  z.strictObject({
    type: z.literal('toolResult'),
    callId: z.string(),
    ok: z.boolean(),
    output: z.string(),
    error: z.string().optional(),
    exitCode: z.number().optional(),
  }),
  z.strictObject({
    type: z.literal('permission'),
    requestId: z.string(),
    callId: z.string().optional(),
    kind: toolKind,
    title: z.string(),
    detail: z.string().optional(),
    path: z.string().optional(),
    command: z.string().optional(),
    diff: z.string().optional(),
    canAlwaysAllow: z.boolean(),
    flag: z.string().optional(),
  }),
  z.strictObject({
    type: z.literal('permissionResolved'),
    requestId: z.string(),
    decision: permissionDecision,
    by: z.enum(['user', 'rule']),
    kind: toolKind.optional(),
    title: z.string().optional(),
    path: z.string().optional(),
    command: z.string().optional(),
    mode: modeChoice.optional(),
  }),
  /** Plan mode: the agent asks to leave it with this plan (markdown). */
  z.strictObject({ type: z.literal('planApproval'), requestId: z.string(), plan: z.string() }),
  z.strictObject({
    type: z.literal('planResolved'),
    requestId: z.string(),
    decision: planDecision,
    feedback: z.string().optional(),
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
  'notice',
  'toolCall',
  'toolOutput',
  'toolResult',
  'permission',
  'permissionResolved',
  'planApproval',
  'planResolved',
]);

/** A saved tool call (S-22), shown collapsed like a live one. */
export const toolViewSchema = z.strictObject({
  callId: z.string(),
  tool: z.string(),
  kind: toolKind,
  title: z.string(),
  ok: z.boolean(),
  output: z.string(),
  error: z.string().optional(),
});
export type ToolView = z.infer<typeof toolViewSchema>;

/**
 * One saved turn shown when a session opens (S-19). S-22: `tool` turns
 * (with `tool`) and answered `permission` turns (with `permission`).
 */
export const historyItemSchema = z.strictObject({
  role: z.enum(['user', 'assistant', 'notice', 'tool', 'permission']),
  text: z.string(),
  level: noticeLevel.optional(),
  tool: toolViewSchema.optional(),
  permission: z.strictObject({ decision: permissionDecision, by: z.enum(['user', 'rule']) }).optional(),
  /** S-25: names of the files attached to a user message (`@src/a.ts`, `#ticket.md`), shown as chips. */
  attachments: z.array(z.string()).max(100).optional(),
  /** S-34: index of the turn in the transcript (search hits name it; `revealTurn` scrolls to it). */
  turn: z.number().int().nonnegative().optional(),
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

/** One files-touched chip (S-23). */
export const touchedFileSchema = z.strictObject({
  /** Sent back in `openFileTouched`: the front-matter form (relative to cwd, else absolute). */
  id: z.string(),
  label: z.string(),
  /** The session created the file: its diff is against empty. */
  created: z.boolean().optional(),
});
export type TouchedFileView = z.infer<typeof touchedFileSchema>;

/**
 * A red "vault content copied to <path>" notice (S-24): a file that changed
 * during the turn holds vault content. `pending` shows Delete File / Keep.
 */
export const vaultCopySchema = z.strictObject({
  id: z.string(),
  /** Shown: relative to the repo, platform separators. */
  path: z.string(),
  /** Why, e.g. "copies vault file ticket.md". */
  reason: z.string(),
  state: z.enum(['pending', 'deleted', 'kept', 'deleteFailed']),
});
export type VaultCopyView = z.infer<typeof vaultCopySchema>;

/** The header's billing badge (S-37). */
export const billingSchema = z.strictObject({ route: z.enum(['copilot', 'anthropic']), inferred: z.boolean() });
export type BillingView = z.infer<typeof billingSchema>;

export const modelOptionSchema = z.strictObject({ id: z.string(), label: z.string() });
export type ModelOption = z.infer<typeof modelOptionSchema>;

/** One entry of the header's provider switch. */
export const providerChoiceSchema = z.strictObject({
  id: switchableProvider,
  label: z.string(),
  billing: z.enum(['copilot', 'anthropic']).optional(),
  available: z.boolean(),
  /** Why it is not available (tooltip). */
  reason: z.string().optional(),
});
export type ProviderChoiceView = z.infer<typeof providerChoiceSchema>;

/** One row of the context-window breakdown (header meter popover). */
export const contextCategorySchema = z.strictObject({
  id: z.string().max(MAX_ID),
  name: z.string().max(200),
  tokens: z.number().nonnegative(),
});
export type ContextCategoryView = z.infer<typeof contextCategorySchema>;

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
    /** S-37: who pays for the session; `inferred` = older file, guessed from its provider. */
    billing: billingSchema.optional(),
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
    /** Ids of the favourite models of this provider, in the user's order (shown first). */
    favorites: z.array(z.string()).max(500).optional(),
  }),
  /**
   * The provider switch. `locked` once the session had a message (a session
   * never switches billing route): then only label and badge are shown.
   * `choices` empty = no switch (test provider, reopened session).
   */
  z.strictObject({
    type: z.literal('providers'),
    current: z.string(),
    choices: z.array(providerChoiceSchema).max(10),
    locked: z.boolean(),
  }),
  /**
   * The reasoning effort slider. `available` false = the provider has no
   * effort setting (`reason` is the tooltip); `note` e.g. "this model has
   * no reasoning effort; none is sent".
   */
  z.strictObject({
    type: z.literal('effort'),
    effort: effortChoice,
    available: z.boolean(),
    reason: z.string().optional(),
    note: z.string().optional(),
  }),
  /**
   * The mode picker: the session's mode, and per mode whether this provider
   * can do it (`reason` = tooltip of a disabled one). `choices` empty = the
   * provider has no modes (picker disabled, `reason`).
   */
  z.strictObject({
    type: z.literal('mode'),
    mode: modeChoice,
    choices: z
      .array(z.strictObject({ id: modeChoice, available: z.boolean(), reason: z.string().optional() }))
      .max(MODE_CHOICES.length),
    reason: z.string().optional(),
  }),
  /** Files touched by the session so far, first-touched order (S-23); re-sent whole on every change. */
  z.strictObject({ type: z.literal('filesTouched'), files: z.array(touchedFileSchema).max(5000) }),
  /**
   * S-26 "Wrap Up" button: `available` false when the provider can't
   * summarize (no `ask`); `running` while a wrap-up is in flight.
   */
  z.strictObject({ type: z.literal('wrapUp'), available: z.boolean(), running: z.boolean() }),
  /**
   * S-34: scroll the saved turn `turn` (HistoryItem.turn; the nearest shown
   * one after it when that turn has no line, e.g. a file edit) into view and
   * highlight it briefly. Opening a search hit sends it after `init`.
   */
  z.strictObject({ type: z.literal('revealTurn'), turn: z.number().int().nonnegative() }),
  /**
   * The session's working folder and its git branch, shown above the message
   * box. `branch` is the short commit id on a detached HEAD (`detached`);
   * both absent when the folder is not a git repository.
   */
  z.strictObject({
    type: z.literal('workspace'),
    cwd: z.string().max(4096),
    branch: z.string().max(MAX_ID).optional(),
    detached: z.boolean().optional(),
  }),
  /**
   * How full the model's context window is (header meter). `categories` as
   * the provider reports them, in its order; absent = total only.
   */
  z.strictObject({
    type: z.literal('context'),
    usedTokens: z.number().nonnegative(),
    limitTokens: z.number().positive(),
    categories: z.array(contextCategorySchema).max(50).optional(),
  }),
  /** S-26: text put into the empty message box (Continue from a handoff); never sent by itself. */
  z.strictObject({ type: z.literal('draft'), text: z.string().max(MAX_PROMPT) }),
  /** A vault-copy notice (S-24), added or updated by `id`. */
  z.strictObject({ type: z.literal('vaultCopy'), notice: vaultCopySchema }),
  /**
   * S-25: suggestions for the `mentionQuery` with this `requestId`.
   * `empty` is shown instead of a list (e.g. "No work item" for `#` in an Inbox session).
   */
  z.strictObject({
    type: z.literal('mentionResults'),
    requestId: z.number(),
    kind: mentionKind,
    items: z.array(mentionItemSchema).max(100),
    empty: z.string().optional(),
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

/** `text` cut to `max` characters with a note (webview display only). */
export function clampText(text: string, max: number = WEBVIEW_OUTPUT_MAX): string {
  if (text.length <= max) return text;
  const more = (text.length - max).toLocaleString('en-US');
  return `${text.slice(0, max)}\n… (${more} more characters in the transcript)`;
}

/**
 * A stream event as posted to the webview (S-22): big tool output, input
 * and diffs are cut, so a 2 MB file read never crosses the webview
 * boundary. The transcript gets the original event.
 */
export function forWebview(e: StreamEvent): StreamEvent {
  switch (e.type) {
    case 'toolResult':
      return e.output.length > WEBVIEW_OUTPUT_MAX ? { ...e, output: clampText(e.output) } : e;
    case 'toolOutput':
      return e.text.length > WEBVIEW_OUTPUT_MAX ? { ...e, text: clampText(e.text) } : e;
    case 'toolCall': {
      let json: string;
      try {
        json = JSON.stringify(e.input) ?? '';
      } catch {
        json = String(e.input);
      }
      return json.length > WEBVIEW_INPUT_MAX ? { ...e, input: clampText(json, WEBVIEW_INPUT_MAX) } : e;
    }
    case 'permission':
      return e.diff && e.diff.length > WEBVIEW_OUTPUT_MAX ? { ...e, diff: clampText(e.diff) } : e;
    case 'planApproval':
      return e.plan.length > WEBVIEW_OUTPUT_MAX ? { ...e, plan: clampText(e.plan) } : e;
    default:
      return e;
  }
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
