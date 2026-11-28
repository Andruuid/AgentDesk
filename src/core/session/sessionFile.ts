// Session transcript file, vault format v1 (S-19). Pure: no fs, no vscode.
//
// This format is effectively permanent: search (S-31), the detail panel
// (S-12), handoff (S-26) and every provider (S-35–S-38) read it. Change it
// only by adding optional fields or new turn kinds; readers tolerate both.
//
// File: `projects/<p>/items/<item>/sessions/<YYYY-MM-DD-HHmm>-<slug>.md`,
// Inbox sessions in `inbox/sessions/`. Layout:
//
//   ---
//   id: 7f0c…            (AgentDesk session id)
//   title: Analyse discount rules
//   titleSource: auto     (auto | manual; manual is never auto-changed)
//   workItem: shop/SHOP-482-checkout   (item id `<projectSlug>/<folder>`; null = Inbox)
//   provider: copilot
//   model: gpt-4o         (resolved model id)
//   status: idle          (persisted states only: idle | error | done)
//   created: 2026-11-28T09:15:00.000Z
//   updated: 2026-11-28T09:20:00.000Z
//   archived: false
//   filesTouched: []
//   summary: null
//   billing: copilot      (S-37: copilot | anthropic, from the provider at creation)
//   (optional: providerSessionId — the SDK's own session id, written by S-36
//   once known, resumed on reopen; unknown keys are kept)
//   (optional: effort — the reasoning effort picked in the chat header,
//   low | medium | high | xhigh | max; absent = the provider's default)
//   (optional: context — `{ used, limit }`, the last context-window figures
//   in tokens, so a reopened session's header meter shows at once)
//   (optional: mode — the chat's mode picker, acceptEdits | plan | bypass;
//   absent = default, ask before edits)
//
// S-37 `billing`: who pays for the session (`copilot` = the Copilot plan,
// `anthropic` = the user's Anthropic account through Claude Code). Written
// when the session is created and never changed: a session never switches
// billing route on resume. Files from before S-37 have none; readers infer
// it from `provider` (`sessionBilling`, marked inferred) and it is not
// written back, so the inference stays visible.
//
// S-42 `kind`: `external` marks a stub session that ran in an agent outside
// AgentDesk (VS Code's built-in Claude agent); it has no turns, and
// `externalAgent` (e.g. `vscode-claude`) + `externalNote` say where the
// transcript lives. Absent = a normal chat session (`sessionKind`).
//   ---
//
//   # Analyse discount rules
//
//   <!-- agentdesk:turn {"n":1,"kind":"user","at":"…"} -->
//   ## You
//
//   …content, byte-for-byte…
//   <!-- agentdesk:end 1 -->
//
// Turns are delimited by the HTML-comment markers, never by headings, so a
// reply containing `## Assistant` or nested code fences round-trips exactly.
// The `## …` heading after each open marker is decoration for humans and is
// regenerated on every write. The open marker carries the turn number `n`
// (1, 2, 3, …), the `kind` and the kind's fields as one-line JSON (`--` is
// written as `--` so the JSON never closes the comment). The kind's main
// text (see CONTENT_FIELD) is the block content: tool / shell / fileEdit
// output is wrapped in a code fence longer than any backtick run inside it.
// Inside content, `<!-- agentdesk:` is escaped as `<!--\ agentdesk:` (one
// more backslash per level), so content can never fake a marker.
//
// A file whose markers don't line up (missing end, wrong number, bad JSON,
// text outside the markers) parses with `problems`: callers open it
// read-only and never write it back.

import { parseDocument, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import { splitFrontMatter } from '../vault/frontMatter';
import { persistedStatus } from './statusMachine';

/** Turn kinds of format v1, from docs/provider-events.md. */
export const TURN_KINDS = ['user', 'assistant', 'tool', 'shell', 'fileEdit', 'permission', 'notice'] as const;
export type TurnKind = (typeof TURN_KINDS)[number];
export type ToolKind = 'read' | 'edit' | 'shell' | 'search' | 'web' | 'mcp' | 'other';
export type NoticeLevel = 'info' | 'warning' | 'error';

interface TurnBase {
  /** ISO time the turn was recorded. */
  at?: string;
}
export interface UserTurn extends TurnBase {
  kind: 'user';
  text: string;
  /**
   * S-25: names of the files attached to this message (`@src/checkout.ts`
   * relative to the session cwd, `#ticket.md` relative to the item's
   * `context/`), in the turn marker. Names only: the content went into the
   * request and is not kept here.
   */
  attachments?: string[];
}
export interface AssistantTurn extends TurnBase {
  kind: 'assistant';
  text: string;
  /** Resolved model id. */
  model?: string;
  reasoning?: string;
}
export interface ToolTurn extends TurnBase {
  kind: 'tool';
  callId: string;
  tool: string;
  toolKind: ToolKind;
  title: string;
  input?: unknown;
  ok: boolean;
  /** Full output (decided: transcripts keep full tool output). */
  output: string;
  error?: string;
}
export interface ShellTurn extends TurnBase {
  kind: 'shell';
  callId: string;
  command: string;
  cwd?: string;
  exitCode?: number;
  output: string;
}
export interface FileEditTurn extends TurnBase {
  kind: 'fileEdit';
  callId?: string;
  path: string;
  op: 'create' | 'edit' | 'delete';
  /** Always a unified diff. */
  diff: string;
}
export interface PermissionTurn extends TurnBase {
  kind: 'permission';
  requestId: string;
  toolKind: ToolKind;
  title: string;
  path?: string;
  command?: string;
  decision: 'allow' | 'allowAlways' | 'deny';
  by: 'user' | 'rule';
}
export interface NoticeTurn extends TurnBase {
  kind: 'notice';
  level: NoticeLevel;
  code?: string;
  text: string;
}
/** A kind this version does not know (written by a newer AgentDesk). Kept and written back unchanged. */
export interface UnknownTurn {
  kind: 'unknown';
  originalKind: string;
  meta: Record<string, unknown>;
  content: string;
}

export type Turn =
  UserTurn | AssistantTurn | ToolTurn | ShellTurn | FileEditTurn | PermissionTurn | NoticeTurn | UnknownTurn;

export interface SessionMeta {
  id: string;
  title: string;
  titleSource: 'auto' | 'manual';
  /** Work item id `<projectSlug>/<folder>`; undefined = Inbox. */
  workItem?: string;
  provider: string;
  model?: string;
  /** Persisted status: `idle`, `error` or `done` (never `running` / `needs-input`). */
  status: string;
  created: string;
  updated: string;
  archived: boolean;
  filesTouched: string[];
  summary?: string;
  /** The SDK's own session id (Copilot SDK / Claude); absent for vscode.lm. */
  providerSessionId?: string;
  /** `copilot` | `anthropic` (S-37); absent in older files (see `sessionBilling`). */
  billing?: string;
  /** Reasoning effort picked in the chat header (`low` … `max`); absent = provider default. */
  effort?: string;
  /** Last context-window figures in tokens (chat header meter); absent = none known. */
  context?: { used: number; limit: number };
  /** Mode picked in the chat (`acceptEdits` | `plan` | `bypass`); absent = `default`. */
  mode?: string;
  /** S-42: `external` for a stub of a session in another agent; absent = `chat` (see `sessionKind`). */
  kind?: string;
  /** S-42: which external agent holds the transcript (`vscode-claude`). */
  externalAgent?: string;
  /** S-42: where the transcript lives, for humans. */
  externalNote?: string;
  /** Unknown front-matter keys, written back after the known ones. */
  extra: Record<string, unknown>;
}

export interface SessionDocument {
  meta: SessionMeta;
  turns: Turn[];
}

export interface ParsedSessionHead {
  meta?: SessionMeta;
  /** Why the front-matter could not be read. */
  warning?: string;
}

export interface ParsedSessionFile {
  /** Undefined when the front-matter is missing or invalid. */
  meta?: SessionMeta;
  /** Turns read before the first problem. */
  turns: Turn[];
  /** Front-matter and marker problems; any problem means read-only. */
  problems: string[];
}

export const DEFAULT_TITLE = 'New session';

// ---------------------------------------------------------------- front-matter

const text = z.union([z.string(), z.number().transform(String)]);
const timestamp = z.union([z.string(), z.date().transform((d) => d.toISOString())]);
const optionalText = z.union([text, z.null().transform(() => undefined)]).optional();

const KNOWN_KEYS = [
  'id',
  'title',
  'titleSource',
  'workItem',
  'provider',
  'model',
  'status',
  'created',
  'updated',
  'archived',
  'filesTouched',
  'summary',
  'providerSessionId',
  'billing',
  'effort',
  'context',
  'mode',
  'kind',
  'externalAgent',
  'externalNote',
] as const;

const metaSchema = z
  .object({
    id: text.pipe(z.string().trim().min(1)),
    title: optionalText,
    titleSource: z.enum(['auto', 'manual']).catch('auto').default('auto'),
    workItem: optionalText,
    provider: optionalText,
    model: optionalText,
    status: optionalText,
    created: timestamp.optional(),
    updated: timestamp.optional(),
    archived: z.boolean().catch(false).default(false),
    filesTouched: z.array(text).catch([]).default([]),
    summary: optionalText,
    providerSessionId: optionalText,
    billing: optionalText,
    effort: optionalText,
    context: z.object({ used: z.number().nonnegative(), limit: z.number().positive() }).optional().catch(undefined),
    mode: optionalText,
    kind: optionalText,
    externalAgent: optionalText,
    externalNote: optionalText,
  })
  .loose();

// ---------------------------------------------------------------- billing (S-37)

export type BillingRoute = 'copilot' | 'anthropic';

/** The billing route of a provider id; undefined for test doubles and unknown providers. */
export function billingForProvider(provider: string | undefined): BillingRoute | undefined {
  if (provider === 'copilot') return 'copilot';
  if (provider === 'claude-code') return 'anthropic';
  return undefined;
}

export interface SessionBilling {
  route: BillingRoute;
  /** True when the file has no (valid) `billing` and it was inferred from `provider`. */
  inferred: boolean;
}

/** A session's billing route: the recorded one, else inferred from its provider. */
export function sessionBilling(meta: { billing?: string; provider?: string }): SessionBilling | undefined {
  const recorded = meta.billing?.trim().toLowerCase();
  if (recorded === 'copilot' || recorded === 'anthropic') return { route: recorded, inferred: false };
  const route = billingForProvider(meta.provider);
  return route ? { route, inferred: true } : undefined;
}

/** "Billed: Anthropic" / "Billed: Copilot plan (inferred)". */
export function billingLabel(b: SessionBilling): string {
  return `Billed: ${b.route === 'anthropic' ? 'Anthropic' : 'Copilot plan'}${b.inferred ? ' (inferred)' : ''}`;
}

/**
 * Why `providerId` must not continue this session (it would bill another
 * route than the session's), or undefined when it may.
 */
export function billingMismatch(meta: { billing?: string; provider?: string }, providerId: string): string | undefined {
  const b = sessionBilling(meta);
  const next = billingForProvider(providerId);
  if (!b || !next || b.route === next) return undefined;
  const to = b.route === 'anthropic' ? 'Anthropic' : 'the Copilot plan';
  return `This session is billed to ${to}${b.inferred ? ' (inferred)' : ''} and a session never switches billing route, so it opens read-only.`;
}

// ---------------------------------------------------------------- kind (S-42)

export type SessionKind = 'chat' | 'external';

/** `external` for a stub of a session held by another agent; anything else (or absent) is `chat`. */
export function sessionKind(meta: { kind?: string }): SessionKind {
  return meta.kind?.trim().toLowerCase() === 'external' ? 'external' : 'chat';
}

/** A new session's front-matter. */
export function newSessionMeta(input: {
  id: string;
  provider: string;
  model?: string;
  workItem?: string;
  title?: string;
  now?: Date;
}): SessionMeta {
  const ts = (input.now ?? new Date()).toISOString();
  return {
    id: input.id,
    title: input.title ?? DEFAULT_TITLE,
    titleSource: 'auto',
    ...(input.workItem ? { workItem: input.workItem } : {}),
    provider: input.provider,
    ...(input.model ? { model: input.model } : {}),
    status: 'idle',
    created: ts,
    updated: ts,
    archived: false,
    filesTouched: [],
    ...(billingForProvider(input.provider) ? { billing: billingForProvider(input.provider) } : {}),
    extra: {},
  };
}

/**
 * Reads only the front-matter. `textIn` may be just the first few KB of the
 * file (the catalog reads no more): the body is never looked at.
 */
export function parseSessionHead(textIn: string): ParsedSessionHead {
  const { frontMatter } = splitFrontMatter(textIn);
  if (frontMatter === undefined) return { warning: 'no front-matter' };
  const doc = parseDocument(frontMatter);
  if (doc.errors.length) return { warning: `invalid YAML: ${firstLine(doc.errors[0])}` };
  const raw: unknown = doc.toJS() ?? {};
  const r = metaSchema.safeParse(raw);
  if (!r.success) return { warning: `invalid front-matter: ${z.prettifyError(r.error).replace(/\s*\n\s*/g, '; ')}` };
  const d = r.data;
  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!(KNOWN_KEYS as readonly string[]).includes(k)) extra[k] = v;
  }
  const created = d.created ?? d.updated ?? new Date(0).toISOString();
  const meta: SessionMeta = {
    id: d.id,
    title: d.title?.trim() || DEFAULT_TITLE,
    titleSource: d.titleSource,
    provider: d.provider ?? 'copilot',
    // S-21: a transient status (running / needs-input) is never valid on disk.
    status: persistedStatus(d.status),
    created,
    updated: d.updated ?? created,
    archived: d.archived,
    filesTouched: d.filesTouched,
    extra,
  };
  if (d.workItem?.trim()) meta.workItem = d.workItem.trim();
  if (d.model) meta.model = d.model;
  if (d.summary) meta.summary = d.summary;
  if (d.providerSessionId) meta.providerSessionId = d.providerSessionId;
  if (d.billing) meta.billing = d.billing;
  if (d.effort?.trim()) meta.effort = d.effort.trim();
  if (d.context) meta.context = { used: d.context.used, limit: d.context.limit };
  if (d.mode?.trim()) meta.mode = d.mode.trim();
  if (d.kind?.trim()) meta.kind = d.kind.trim();
  if (d.externalAgent) meta.externalAgent = d.externalAgent;
  if (d.externalNote) meta.externalNote = d.externalNote;
  return { meta };
}

function serializeMeta(meta: SessionMeta): string {
  const fm: Record<string, unknown> = {
    id: meta.id,
    title: meta.title,
    titleSource: meta.titleSource,
    workItem: meta.workItem ?? null,
    provider: meta.provider,
    model: meta.model ?? null,
    status: meta.status,
    created: meta.created,
    updated: meta.updated,
    archived: meta.archived,
    filesTouched: [...meta.filesTouched],
    summary: meta.summary ?? null,
  };
  if (meta.providerSessionId) fm.providerSessionId = meta.providerSessionId;
  if (meta.billing) fm.billing = meta.billing;
  if (meta.effort) fm.effort = meta.effort;
  if (meta.context) fm.context = { used: meta.context.used, limit: meta.context.limit };
  if (meta.mode && meta.mode !== 'default') fm.mode = meta.mode;
  if (meta.kind) fm.kind = meta.kind;
  if (meta.externalAgent) fm.externalAgent = meta.externalAgent;
  if (meta.externalNote) fm.externalNote = meta.externalNote;
  for (const [k, v] of Object.entries(meta.extra)) if (!(k in fm)) fm[k] = v;
  return stringifyYaml(fm, { lineWidth: 0 });
}

// ---------------------------------------------------------------- turns

/** Which field of each kind is the block content (the rest goes into the marker). */
const CONTENT_FIELD: Record<TurnKind, string | undefined> = {
  user: 'text',
  assistant: 'text',
  tool: 'output',
  shell: 'output',
  fileEdit: 'diff',
  permission: undefined,
  notice: 'text',
};
/** Kinds whose content is wrapped in a code fence (with its info string). */
const FENCED: Partial<Record<TurnKind, string>> = { tool: 'text', shell: 'console', fileEdit: 'diff' };

const toolKind = z.enum(['read', 'edit', 'shell', 'search', 'web', 'mcp', 'other']).catch('other');
const at = z.string().optional();
const TURN_SCHEMAS: Record<TurnKind, z.ZodType> = {
  user: z.object({ at, text: z.string(), attachments: z.array(z.string()).optional() }).loose(),
  assistant: z.object({ at, text: z.string(), model: z.string().optional(), reasoning: z.string().optional() }).loose(),
  tool: z
    .object({
      at,
      callId: z.string(),
      tool: z.string(),
      toolKind,
      title: z.string(),
      input: z.unknown().optional(),
      ok: z.boolean(),
      output: z.string(),
      error: z.string().optional(),
    })
    .loose(),
  shell: z
    .object({
      at,
      callId: z.string(),
      command: z.string(),
      cwd: z.string().optional(),
      exitCode: z.number().optional(),
      output: z.string(),
    })
    .loose(),
  fileEdit: z
    .object({
      at,
      callId: z.string().optional(),
      path: z.string(),
      op: z.enum(['create', 'edit', 'delete']),
      diff: z.string(),
    })
    .loose(),
  permission: z
    .object({
      at,
      requestId: z.string(),
      toolKind,
      title: z.string(),
      path: z.string().optional(),
      command: z.string().optional(),
      decision: z.enum(['allow', 'allowAlways', 'deny']),
      by: z.enum(['user', 'rule']),
    })
    .loose(),
  notice: z
    .object({
      at,
      level: z.enum(['info', 'warning', 'error']).catch('info'),
      code: z.string().optional(),
      text: z.string(),
    })
    .loose(),
};

function isTurnKind(k: string): k is TurnKind {
  return (TURN_KINDS as readonly string[]).includes(k);
}

function heading(turn: Turn): string {
  const one = (s: string): string => s.replace(/\s+/g, ' ').trim();
  switch (turn.kind) {
    case 'user':
      return '## You';
    case 'assistant':
      return '## Assistant';
    case 'tool':
      return `## Tool: ${one(turn.title) || turn.tool}${turn.ok ? '' : ' (failed)'}`;
    case 'shell':
      return `## Shell: ${one(turn.command)}`;
    case 'fileEdit':
      return `## ${turn.op === 'create' ? 'Created' : turn.op === 'delete' ? 'Deleted' : 'Edited'}: ${one(turn.path)}`;
    case 'permission':
      return `## Permission: ${one(turn.title)} (${turn.decision})`;
    case 'notice':
      return `## Notice (${turn.level})`;
    case 'unknown':
      return `## ${one(turn.originalKind)}`;
  }
}

const ESCAPE = /<!--(\\*) agentdesk:/g;
const UNESCAPE = /<!--\\(\\*) agentdesk:/g;
const escapeContent = (s: string): string => s.replace(ESCAPE, '<!--\\$1 agentdesk:');
const unescapeContent = (s: string): string => s.replace(UNESCAPE, '<!--$1 agentdesk:');
const markerJson = (o: unknown): string => JSON.stringify(o).replace(/--/g, '-\\u002d');

function fenceFor(content: string): string {
  let longest = 0;
  for (const m of content.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  return '`'.repeat(Math.max(3, longest + 1));
}

function serializeTurn(turn: Turn, n: number): string {
  let kind: string;
  let meta: Record<string, unknown>;
  let content: string;
  let fenceLang: string | undefined;
  if (turn.kind === 'unknown') {
    kind = turn.originalKind;
    meta = { ...turn.meta };
    content = turn.content;
  } else {
    kind = turn.kind;
    const field = CONTENT_FIELD[turn.kind];
    const { kind: _k, ...rest } = turn as unknown as Record<string, unknown>;
    content = field ? String(rest[field] ?? '') : '';
    if (field) delete rest[field];
    meta = rest;
    fenceLang = FENCED[turn.kind];
  }
  for (const k of Object.keys(meta)) if (meta[k] === undefined) delete meta[k];
  const open = `<!-- agentdesk:turn ${markerJson({ n, kind, ...meta })} -->`;
  let body = escapeContent(content);
  if (fenceLang !== undefined) {
    const fence = fenceFor(body);
    body = `${fence}${fenceLang}\n${body}\n${fence}`;
  }
  return `${open}\n${heading(turn)}\n\n${body}\n<!-- agentdesk:end ${n} -->\n`;
}

/** The whole file text. Always LF line endings. Pure. */
export function serializeSessionFile(doc: SessionDocument): string {
  const title = doc.meta.title.replace(/\s+/g, ' ').trim() || DEFAULT_TITLE;
  const blocks = doc.turns.map((t, i) => serializeTurn(t, i + 1));
  return `---\n${serializeMeta(doc.meta)}---\n\n# ${title}\n${blocks.map((b) => `\n${b}`).join('')}`;
}

// ---------------------------------------------------------------- parsing

const MARKER = /^<!-- agentdesk:(turn|end) (.*?) -->[ \t]*\r?$/gm;

/**
 * Parses a whole session file. Pure. Never throws: problems are reported in
 * `problems` and the turns read so far are returned. CRLF files are
 * tolerated (their content gets LF line endings).
 */
export function parseSessionFile(textIn: string): ParsedSessionFile {
  const problems: string[] = [];
  const head = parseSessionHead(textIn);
  if (head.warning) problems.push(`Front-matter: ${head.warning}`);
  const split = splitFrontMatter(textIn);
  const crlf = split.eol === '\r\n';
  const body = split.body;
  const turns: Turn[] = [];

  const lineOf = (pos: number): number => {
    const before = textIn.length - body.length + pos;
    return textIn.slice(0, before).split('\n').length;
  };
  const checkGap = (from: number, to: number, allowTitle: boolean): boolean => {
    let gap = body.slice(from, to);
    if (allowTitle) gap = gap.replace(/^\s*# [^\n]*\n?/, '');
    if (gap.trim()) {
      problems.push(`Text outside the turn markers at line ${lineOf(from + gap.search(/\S/))}.`);
      return false;
    }
    return true;
  };

  let pos = 0;
  let open: { n: number; json: string; end: number; line: number } | undefined;
  MARKER.lastIndex = 0;
  for (let m = MARKER.exec(body); m; m = MARKER.exec(body)) {
    const [line, type, arg] = m as unknown as [string, 'turn' | 'end', string];
    const lineEnd = m.index + line.length + (body[m.index + line.length] === '\n' ? 1 : 0);
    if (type === 'turn') {
      if (open) {
        problems.push(`Turn ${open.n} (line ${open.line}) has no end marker.`);
        return { meta: head.meta, turns, problems };
      }
      if (!checkGap(pos, m.index, turns.length === 0)) return { meta: head.meta, turns, problems };
      let n = NaN;
      try {
        const parsed: unknown = JSON.parse(arg);
        n = typeof parsed === 'object' && parsed !== null ? Number((parsed as { n?: unknown }).n) : NaN;
      } catch {
        // reported below
      }
      if (!Number.isInteger(n)) {
        problems.push(`Turn marker at line ${lineOf(m.index)} has invalid data.`);
        return { meta: head.meta, turns, problems };
      }
      if (n !== turns.length + 1) {
        problems.push(`Turn marker at line ${lineOf(m.index)} has number ${n}, expected ${turns.length + 1}.`);
        return { meta: head.meta, turns, problems };
      }
      open = { n, json: arg, end: lineEnd, line: lineOf(m.index) };
    } else {
      if (!open || Number(arg) !== open.n) {
        problems.push(`End marker at line ${lineOf(m.index)} does not match a turn.`);
        return { meta: head.meta, turns, problems };
      }
      let inner = body.slice(open.end, m.index);
      if (crlf) inner = inner.replace(/\r\n/g, '\n');
      const turn = readTurn(open.json, inner, open.n, problems);
      if (!turn) return { meta: head.meta, turns, problems };
      turns.push(turn);
      open = undefined;
      pos = lineEnd;
    }
  }
  if (open) problems.push(`Turn ${open.n} (line ${open.line}) has no end marker.`);
  else checkGap(pos, body.length, turns.length === 0);
  return { meta: head.meta, turns, problems };
}

function readTurn(json: string, inner: string, n: number, problems: string[]): Turn | undefined {
  // inner = "<heading>\n\n<content>\n"
  if (!inner.endsWith('\n')) {
    problems.push(`Turn ${n}: the end marker must start its own line.`);
    return undefined;
  }
  let content = inner.slice(0, -1);
  const nl = content.indexOf('\n');
  if (!content.startsWith('## ') || nl < 0 || content[nl + 1] !== '\n') {
    problems.push(`Turn ${n}: the "## …" heading line after the marker is missing.`);
    return undefined;
  }
  content = content.slice(nl + 2);
  const markerData = JSON.parse(json) as Record<string, unknown>;
  const { n: _n, kind, ...meta } = markerData;
  const kindName = String(kind ?? '');
  if (!kindName) {
    problems.push(`Turn ${n}: the marker has no kind.`);
    return undefined;
  }
  const known = isTurnKind(kindName) ? kindName : undefined;
  if (known && FENCED[known] !== undefined) {
    const first = content.indexOf('\n');
    const fence = /^(`{3,})/.exec(content)?.[1];
    const lastNl = content.lastIndexOf('\n');
    if (!fence || first < 0 || lastNl < first || content.slice(lastNl + 1) !== fence) {
      problems.push(`Turn ${n}: the code fence around the ${kindName} output is broken.`);
      return undefined;
    }
    content = first === lastNl ? '' : content.slice(first + 1, lastNl);
  }
  content = unescapeContent(content);
  if (!known) return { kind: 'unknown', originalKind: kindName, meta, content };
  const field = CONTENT_FIELD[known];
  const candidate = field ? { ...meta, [field]: content } : meta;
  const r = TURN_SCHEMAS[known].safeParse(candidate);
  if (!r.success) {
    problems.push(`Turn ${n} (${kindName}): ${z.prettifyError(r.error).replace(/\s*\n\s*/g, '; ')}`);
    return undefined;
  }
  // Keep the file's key order, so a parse + serialize gives the same bytes.
  const data = r.data as Record<string, unknown>;
  const out: Record<string, unknown> = { kind: known };
  for (const k of Object.keys(candidate)) if (data[k] !== undefined) out[k] = data[k];
  for (const k of Object.keys(data)) if (!(k in out) && data[k] !== undefined) out[k] = data[k];
  return out as unknown as Turn;
}

function firstLine(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.split(/\r?\n/, 1)[0] ?? msg;
}
