// Session file -> search index rows (S-31). Pure, no I/O, no vscode import.
//
// One row per transcript turn (tool and shell output included: decided,
// "transcripts keep full tool output, and search indexes it") plus one row
// for the title and summary (`turn: TITLE_TURN`). The parser is S-19's
// `parseSessionFile`; a file with marker problems still yields the turns read
// before the first problem, and a file with invalid front-matter falls back
// to what the catalog knows (`SessionRef`).
//
// S-32 adds item and context-file documents next to these.

import { parseSessionFile, type Turn } from '../session/sessionFile';

/** Turn index of the title/summary row. */
export const TITLE_TURN = -1;
/** A single row's text is cut here (a pathological multi-MB tool output stays searchable at its start). */
export const MAX_ROW_CHARS = 1_000_000;

export type RowKind = 'title' | Turn['kind'];

export interface IndexRow {
  /** Index of the turn in the transcript, or TITLE_TURN. */
  readonly turn: number;
  readonly kind: RowKind;
  readonly text: string;
}

/** What the main thread knows about a session file (from the catalog, front-matter only). */
export interface SessionRef {
  readonly file: string;
  readonly id: string;
  readonly title: string;
  readonly updated: string;
  readonly archived: boolean;
}

export interface SessionDoc {
  readonly file: string;
  readonly sessionId: string;
  readonly title: string;
  readonly updated: string;
  readonly archived: boolean;
  readonly rows: readonly IndexRow[];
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
    file: ref.file,
    sessionId: meta?.id ?? ref.id,
    title,
    updated: meta?.updated ?? ref.updated,
    archived: meta?.archived ?? ref.archived,
    rows,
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
