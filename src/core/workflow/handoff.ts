// Handoff notes (S-26): "Wrap Up" asks the session's provider for a summary
// and writes it to the session front-matter (`summary`) and to the work
// item's `handoff.md`. No vscode import.
//
// Vault format (migration S-26) — `<item>/handoff.md`:
//
//   ---
//   session: 7f0c…                     (id of the session it was made from)
//   sessionTitle: Analyse discount rules
//   sessionFile: sessions/2026-11-28-0915-analyse-discount-rules.md
//   created: 2026-11-28T10:02:00.000Z
//   ---
//
//   # Handoff
//
//   From [Analyse discount rules](sessions/2026-11-28-0915-analyse-discount-rules.md), 2026-11-28 10:02
//
//   ## Done
//   - …
//
//   ## Open questions
//   - …
//
//   ## Next steps
//   - …
//
// Every Wrap Up replaces `handoff.md`; the version before is kept as
// `handoff.prev.md` (byte-for-byte). The reader is tolerant: the
// front-matter may be missing or invalid, sections may be missing, renamed
// (`What was done`, `Questions`, `Next`), at any heading level, in any
// order, CRLF or LF — a hand-written note works as a handoff too.
// Inbox sessions get a summary only, no handoff.md.

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { parseDocument, stringify as stringifyYaml } from 'yaml';
import type { Turn } from '../session/sessionFile';
import { atomicWrite, type AtomicWriteOptions } from '../vault/atomicWrite';
import { splitFrontMatter } from '../vault/frontMatter';
import type { WriteLock } from '../vault/writeLock';

export const HANDOFF_FILE = 'handoff.md';
export const HANDOFF_PREV_FILE = 'handoff.prev.md';

/** Characters of transcript sent with the wrap-up request (≈ 6k tokens). */
export const TRANSCRIPT_BUDGET = 24_000;
/** Longest single message in that transcript. */
const TURN_MAX = 3_000;
/** Longest `summary` kept in the session front-matter (the catalog reads it). */
export const SUMMARY_MAX = 4_000;

export interface HandoffSections {
  done: string;
  openQuestions: string;
  nextSteps: string;
}

export const SECTION_HEADINGS: Record<keyof HandoffSections, string> = {
  done: 'Done',
  openQuestions: 'Open questions',
  nextSteps: 'Next steps',
};

const ALIASES: Record<keyof HandoffSections, readonly string[]> = {
  done: ['done', 'what was done', 'what has been done', 'completed', 'accomplished', 'progress', 'summary'],
  openQuestions: ['open questions', 'questions', 'open issues', 'open points', 'open', 'blockers', 'risks'],
  nextSteps: ['next steps', 'next', 'next actions', 'todo', 'to do', 'to-do', 'remaining work'],
};

// ---- request ---------------------------------------------------------------

/** The transcript as plain text for the summary request, cut to `budget` (start and end kept). */
export function transcriptForSummary(turns: readonly Turn[], budget: number = TRANSCRIPT_BUDGET): string {
  const lines: string[] = [];
  for (const t of turns) {
    switch (t.kind) {
      case 'user':
        lines.push(`User: ${clip(t.text)}`);
        break;
      case 'assistant':
        lines.push(`Assistant: ${clip(t.text)}`);
        break;
      case 'tool':
        lines.push(`[tool ${t.tool}: ${t.title}${t.ok ? '' : ' (failed)'}]`);
        break;
      case 'shell':
        lines.push(`[shell: ${t.command}${t.exitCode ? ` (exit ${t.exitCode})` : ''}]`);
        break;
      case 'fileEdit':
        lines.push(`[${t.op} file: ${t.path}]`);
        break;
      case 'notice':
        if (t.level !== 'info') lines.push(`[${t.level}: ${clip(t.text, 300)}]`);
        break;
      default:
        break;
    }
  }
  const text = lines.join('\n\n');
  if (text.length <= budget) return text;
  // Keep the start (what the session was about) and most of the end (where it stopped).
  const head = Math.floor(budget * 0.25);
  const marker = `\n\n[… ${(text.length - budget).toLocaleString('en-US')} characters of the middle left out …]\n\n`;
  const tail = Math.max(0, budget - head - marker.length);
  return text.slice(0, head) + marker + text.slice(text.length - tail);
}

function clip(s: string, max = TURN_MAX): string {
  const t = s.replace(/\r\n?/g, '\n').trim();
  return t.length <= max ? t : `${t.slice(0, max)} […]`;
}

/** True when the transcript has something to summarize (a user message and an answer). */
export function hasExchange(turns: readonly Turn[]): boolean {
  return turns.some((t) => t.kind === 'user') && turns.some((t) => t.kind === 'assistant' && t.text.trim());
}

/** The one-shot request sent to the provider's `ask`. */
export function wrapUpPrompt(input: { transcript: string; sessionTitle: string; itemTitle?: string }): string {
  return [
    'Summarize the work session below as a handoff note for whoever continues it later (often the same person, weeks from now).',
    'Answer in markdown with exactly these three sections, in this order, and nothing before or after them:',
    '',
    '## Done',
    '## Open questions',
    '## Next steps',
    '',
    'Use short bullet points. Name files, decisions and commands where they matter. Write "- None" for an empty section. Stay under 300 words.',
    '',
    ...(input.itemTitle ? [`Work item: ${input.itemTitle}`] : []),
    `Session: ${input.sessionTitle}`,
    '',
    'Transcript:',
    '<<<',
    input.transcript,
    '>>>',
  ].join('\n');
}

// ---- answer ----------------------------------------------------------------

/**
 * The three sections from the provider's answer (or any handoff text).
 * Headings at any level, case-insensitive, with aliases. An answer without
 * any known heading counts as "Done". Undefined when nothing is left.
 */
export function parseSections(raw: string): HandoffSections | undefined {
  const text = unwrapFence(raw.replace(/\r\n?/g, '\n')).trim();
  if (!text) return undefined;
  const out: HandoffSections = { done: '', openQuestions: '', nextSteps: '' };
  const parts: Record<keyof HandoffSections, string[]> = { done: [], openQuestions: [], nextSteps: [] };
  let current: keyof HandoffSections | undefined;
  let found = false;
  let inFence = false;
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const heading = inFence ? undefined : /^\s{0,3}(?:#{1,6}\s+|\*\*)(.+?)(?:\*\*)?\s*#*\s*:?\s*$/.exec(line);
    const key = heading ? sectionKey(heading[1]!) : undefined;
    if (key) {
      current = key;
      found = true;
      continue;
    }
    // Headings we don't know (e.g. "# Handoff") end the current section only when at level 1.
    if (!inFence && /^#\s/.test(line)) {
      current = undefined;
      continue;
    }
    if (current) parts[current].push(line);
  }
  if (!found) out.done = text;
  else for (const k of Object.keys(parts) as (keyof HandoffSections)[]) out[k] = parts[k].join('\n').trim();
  return out.done || out.openQuestions || out.nextSteps ? out : undefined;
}

function sectionKey(heading: string): keyof HandoffSections | undefined {
  const h = heading
    .toLowerCase()
    .replace(/[*_`:.]/g, '')
    .replace(/^\d+\s*[).-]?\s*/, '')
    .trim();
  for (const k of Object.keys(ALIASES) as (keyof HandoffSections)[]) if (ALIASES[k].includes(h)) return k;
  return undefined;
}

/** Removes a code fence wrapped around the whole answer (```markdown … ```). */
function unwrapFence(text: string): string {
  const m = /^\s*(```|~~~)[\w-]*\n([\s\S]*?)\n\1\s*$/.exec(text);
  return m ? m[2]! : text;
}

/** The three sections as markdown (`## Done` …); empty ones say "- None". */
export function renderSections(s: HandoffSections): string {
  return (Object.keys(SECTION_HEADINGS) as (keyof HandoffSections)[])
    .map((k) => `## ${SECTION_HEADINGS[k]}\n\n${s[k].trim() || '- None'}`)
    .join('\n\n');
}

/** The session front-matter `summary`: the three sections, capped at SUMMARY_MAX. */
export function summaryText(s: HandoffSections): string {
  const text = renderSections(s);
  return text.length <= SUMMARY_MAX ? text : `${text.slice(0, SUMMARY_MAX - 2).trimEnd()} …`;
}

// ---- handoff.md ------------------------------------------------------------

export interface HandoffSource {
  sessionId: string;
  sessionTitle: string;
  /** Absolute path of the session file; linked relative to the item folder. */
  sessionFile: string | undefined;
  /** ISO time. */
  created: string;
}

/** The text of `handoff.md` for `itemDir`. */
export function renderHandoff(itemDir: string, source: HandoffSource, sections: HandoffSections): string {
  const rel = source.sessionFile ? path.relative(itemDir, source.sessionFile).split(path.sep).join('/') : undefined;
  const fm = stringifyYaml(
    {
      session: source.sessionId,
      sessionTitle: source.sessionTitle,
      sessionFile: rel ?? null,
      created: source.created,
    },
    { lineWidth: 0 },
  );
  const title = source.sessionTitle.replace(/[[\]\\]/g, '\\$&');
  const from = rel ? `[${title}](${encodeURI(rel)})` : title;
  const when = source.created.slice(0, 16).replace('T', ' ');
  return `---\n${fm}---\n\n# Handoff\n\nFrom ${from}, ${when}\n\n${renderSections(sections)}\n`;
}

export interface ParsedHandoff {
  /** Front-matter `session`, when readable. */
  session?: string;
  sessionTitle?: string;
  /** Relative to the item folder, as written. */
  sessionFile?: string;
  created?: string;
  /** The text after the front-matter (CRLF normalized), trimmed. */
  body: string;
  /** Undefined when the body has no text. */
  sections: HandoffSections | undefined;
}

/** Tolerant reader: missing or invalid front-matter and missing sections are fine. */
export function parseHandoff(text: string): ParsedHandoff {
  const { frontMatter, body } = splitFrontMatter(text);
  const out: ParsedHandoff = { body: body.replace(/\r\n?/g, '\n').trim(), sections: undefined };
  if (frontMatter !== undefined) {
    const doc = parseDocument(frontMatter);
    const raw: unknown = doc.errors.length ? undefined : doc.toJS();
    if (raw && typeof raw === 'object') {
      const r = raw as Record<string, unknown>;
      const str = (v: unknown): string | undefined =>
        typeof v === 'string' && v.trim() ? v.trim() : v instanceof Date ? v.toISOString() : undefined;
      const set = (k: 'session' | 'sessionTitle' | 'sessionFile' | 'created'): void => {
        const v = str(r[k]);
        if (v !== undefined) out[k] = v;
      };
      set('session');
      set('sessionTitle');
      set('sessionFile');
      set('created');
    }
  }
  out.sections = parseSections(out.body);
  return out;
}

export interface HandoffWriteDeps {
  readonly writeLock: Pick<WriteLock, 'assertWritable'>;
  readonly atomic?: AtomicWriteOptions;
}

/**
 * Writes `handoff.md` in `itemDir`, first copying the current one (if any)
 * to `handoff.prev.md` byte-for-byte. On a failure before the final write,
 * `handoff.md` is unchanged.
 */
export async function writeHandoff(
  itemDir: string,
  text: string,
  deps: HandoffWriteDeps,
): Promise<{ file: string; kept: boolean }> {
  deps.writeLock.assertWritable();
  const file = path.join(itemDir, HANDOFF_FILE);
  let old: Buffer | undefined;
  try {
    old = await fs.readFile(file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
  }
  if (old) await atomicWrite(path.join(itemDir, HANDOFF_PREV_FILE), old, deps.atomic);
  await atomicWrite(file, text, deps.atomic);
  return { file, kept: !!old };
}

/** Reads `handoff.md` of `itemDir`; undefined when there is none or it can't be read. */
export async function readHandoff(itemDir: string): Promise<string | undefined> {
  try {
    return await fs.readFile(path.join(itemDir, HANDOFF_FILE), 'utf8');
  } catch {
    return undefined;
  }
}
