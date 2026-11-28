// Vault file -> search index document (S-31 sessions, S-32 items, context
// files and projects). Pure, no I/O, no vscode import.
//
// Sessions: one row per transcript turn (tool and shell output included:
// decided, "transcripts keep full tool output, and search indexes it") plus
// one row for the title and summary (`turn: TITLE_TURN`). The parser is
// S-19's `parseSessionFile`; a file with marker problems still yields the
// turns read before the first problem, and a file with invalid front-matter
// falls back to what the path says (`SessionRef`).
//
// Items (S-32): a title row (key + title), a `meta` row (labels, branch,
// project name, phase) and a `notes` row (the body of `item.md`). Context
// files: a title row (the path inside `context/`) and, for md/txt, a
// `context` row with the text; PDFs (S-33): the same, with the text pdfText.ts
// extracts in the worker (cached per file in the index); other files by name
// only. Projects carry no rows:
// their name is stored for the item rows and for display.

import * as path from 'node:path';
import { parseSessionFile, type Turn } from '../session/sessionFile';
import { splitFrontMatter } from '../vault/frontMatter';
import { parseItemFile } from '../vault/itemRepo';
import { parseProjectFile } from '../vault/vaultReader';

/** Turn index of the title/summary row. */
export const TITLE_TURN = -1;
/** A single row's text is cut here (a pathological multi-MB tool output stays searchable at its start). */
export const MAX_ROW_CHARS = 1_000_000;
/** Context files larger than this are indexed by name only. */
export const MAX_CONTEXT_TEXT_BYTES = 8 * 1024 * 1024;
/** PDFs larger than this are indexed by name only (S-33). */
export const MAX_PDF_BYTES = 100 * 1024 * 1024;

export type RowKind = 'title' | Turn['kind'] | 'meta' | 'notes' | 'context';
export type DocKind = 'session' | 'item' | 'context' | 'project';

export interface IndexRow {
  /** Index of the turn in the transcript (items/context: row number), or TITLE_TURN. */
  readonly turn: number;
  readonly kind: RowKind;
  readonly text: string;
}

/** What is known about a session file before reading it (from the catalog or its path). */
export interface SessionRef {
  readonly file: string;
  readonly id: string;
  readonly title: string;
  readonly updated: string;
  readonly archived: boolean;
  /** From the folder the file is in. */
  readonly itemId?: string;
}

export interface SessionDoc {
  readonly kind: 'session';
  readonly file: string;
  readonly sessionId: string;
  readonly itemId: string | undefined;
  readonly title: string;
  readonly updated: string;
  readonly archived: boolean;
  readonly provider: string | undefined;
  readonly rows: readonly IndexRow[];
}

export interface ItemRef {
  readonly file: string;
  readonly itemId: string;
  readonly projectSlug: string;
  /** Display name of the project (slug when unknown). */
  readonly projectName: string;
  readonly archived: boolean;
}

export interface ItemDoc {
  readonly kind: 'item';
  readonly file: string;
  readonly itemId: string;
  readonly projectSlug: string;
  readonly key: string | undefined;
  readonly title: string;
  readonly phase: string | undefined;
  readonly labels: readonly string[];
  readonly branch: string | undefined;
  readonly updated: string;
  readonly archived: boolean;
  readonly rows: readonly IndexRow[];
}

export interface ContextRef {
  readonly file: string;
  readonly itemId: string;
  /** Path inside `context/`, forward slashes. */
  readonly name: string;
  readonly archived: boolean;
  /** File mtime (ms), used as `updated`. */
  readonly mtime: number;
}

/** How the text of a context file is obtained: `text` (read as UTF-8), `pdf` (pdfText.ts, S-33), `none` (name only). */
export type ContextTextKind = 'text' | 'pdf' | 'none';

export interface ContextDoc {
  readonly kind: 'context';
  readonly file: string;
  readonly itemId: string;
  readonly name: string;
  readonly textKind: ContextTextKind;
  readonly updated: string;
  readonly archived: boolean;
  readonly rows: readonly IndexRow[];
}

export interface ProjectDoc {
  readonly kind: 'project';
  readonly file: string;
  readonly slug: string;
  readonly name: string;
  readonly archived: boolean;
  readonly rows: readonly IndexRow[];
}

export type IndexDoc = SessionDoc | ItemDoc | ContextDoc | ProjectDoc;

const TEXT_EXTENSIONS = new Set(['.md', '.markdown', '.txt', '.text', '.log', '.csv', '.json', '.yaml', '.yml']);

/** Which extractor a context file gets. */
export function contextTextKind(file: string, size: number): ContextTextKind {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.pdf') return size <= MAX_PDF_BYTES ? 'pdf' : 'none';
  if (size > MAX_CONTEXT_TEXT_BYTES) return 'none';
  return TEXT_EXTENSIONS.has(ext) ? 'text' : 'none';
}

/** Builds the index document for one session file's text. */
export function sessionDocument(ref: SessionRef, text: string): SessionDoc {
  const parsed = parseSessionFile(text);
  const meta = parsed.meta;
  const title = meta?.title ?? ref.title;
  const rows: IndexRow[] = [];
  const head = [title, meta?.summary].filter((s): s is string => !!s && !!s.trim()).join('\n');
  if (head) rows.push({ turn: TITLE_TURN, kind: 'title', text: cap(head) });
  parsed.turns.forEach((t, i) => {
    const body = turnText(t);
    if (body.trim()) rows.push({ turn: i, kind: t.kind, text: cap(body) });
  });
  return {
    kind: 'session',
    file: ref.file,
    sessionId: meta?.id ?? ref.id,
    itemId: ref.itemId ?? meta?.workItem,
    title,
    updated: meta?.updated ?? ref.updated,
    // The location is the truth (S-15); the flag a hint.
    archived: ref.archived || (meta?.archived ?? false),
    provider: meta?.provider,
    rows,
  };
}

/** Builds the index document of an `item.md`; invalid front-matter falls back to the folder name. */
export function itemDocument(ref: ItemRef, text: string): ItemDoc {
  const parsed = parseItemFile(text);
  const item = parsed.item;
  const folder = ref.itemId.slice(ref.itemId.indexOf('/') + 1);
  const key = item?.key?.trim() || undefined;
  const title = item?.title ?? folder;
  const labels = item?.labels ?? [];
  const branch = item?.branch?.trim() || undefined;
  const phase = item?.phase?.trim() || undefined;
  const body = splitFrontMatter(text).body;
  const rows: IndexRow[] = [{ turn: TITLE_TURN, kind: 'title', text: join(key, title) }];
  const meta = join(labels.join(' '), branch, ref.projectName, phase);
  if (meta.trim()) rows.push({ turn: 0, kind: 'meta', text: meta });
  if (body.trim()) rows.push({ turn: 1, kind: 'notes', text: cap(body) });
  return {
    kind: 'item',
    file: ref.file,
    itemId: ref.itemId,
    projectSlug: ref.projectSlug,
    key,
    title,
    phase,
    labels,
    branch,
    updated: item?.updated ?? item?.created ?? '',
    archived: ref.archived || (item?.archived ?? false),
    rows,
  };
}

/** Builds the index document of a context file; `text` is undefined for name-only files. */
export function contextDocument(ref: ContextRef, textKind: ContextTextKind, text: string | undefined): ContextDoc {
  const rows: IndexRow[] = [{ turn: TITLE_TURN, kind: 'title', text: ref.name }];
  if (text?.trim()) rows.push({ turn: 0, kind: 'context', text: cap(text) });
  return {
    kind: 'context',
    file: ref.file,
    itemId: ref.itemId,
    name: ref.name,
    textKind,
    updated: new Date(ref.mtime).toISOString(),
    archived: ref.archived,
    rows,
  };
}

/** Builds the (row-less) document of a `project.md`: its display name. */
export function projectDocument(ref: { file: string; slug: string; archived: boolean }, text: string): ProjectDoc {
  const parsed = parseProjectFile(text);
  return {
    kind: 'project',
    file: ref.file,
    slug: ref.slug,
    name: parsed.project?.name ?? ref.slug,
    archived: ref.archived,
    rows: [],
  };
}

/** The searchable text of one turn. */
export function turnText(t: Turn): string {
  switch (t.kind) {
    case 'user':
      return join(t.text, t.attachments?.join(' '));
    case 'assistant':
      return t.text;
    case 'tool':
      return join(t.title, t.tool, t.output, t.error);
    case 'shell':
      return join(t.command, t.output);
    case 'fileEdit':
      return join(t.path, t.diff);
    case 'permission':
      return join(t.title, t.path, t.command);
    case 'notice':
      return t.text;
    case 'unknown':
      return t.content;
  }
}

function join(...parts: (string | undefined)[]): string {
  return parts.filter((p): p is string => !!p).join('\n');
}

function cap(s: string): string {
  return s.length > MAX_ROW_CHARS ? s.slice(0, MAX_ROW_CHARS) : s;
}
