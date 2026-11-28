// Session titles and file names (S-19). Pure: no fs, no vscode.
//
// After the first exchange a session gets a title of at most 6 words: the
// provider is asked once (`titlePrompt` → `cleanTitle`), and when it can't
// answer the title is derived from the first user message (`deriveTitle`).
// A manual rename sets `titleSource: manual`; such titles never change
// automatically. The file is named `<YYYY-MM-DD-HHmm>-<title-slug>.md`
// (local time of `created`) and renamed when the title changes.

import { slugify } from '../vault/slug';
import { DEFAULT_TITLE } from './sessionFile';

export const MAX_TITLE_WORDS = 6;
/** Max length of the title part of a session file name. */
export const TITLE_SLUG_MAX = 40;

/** Up to 6 words from the first user message, without code, links and markdown. */
export function deriveTitle(message: string): string {
  const plain = message
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ');
  const line = plain.split(/\r?\n/).find((l) => /[\p{L}\p{N}]/u.test(l)) ?? '';
  return limitWords(line.replace(/^[\s#>*\-+\d.)]+/, '')) || DEFAULT_TITLE;
}

/** Cleans a model's answer to `titlePrompt`; undefined when nothing usable is left. */
export function cleanTitle(raw: string): string | undefined {
  const line = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => /[\p{L}\p{N}]/u.test(l));
  if (!line) return undefined;
  const t = limitWords(
    line
      .replace(/^(title|session title)\s*:\s*/i, '')
      .replace(/[*_#`]/g, '')
      .replace(/^["'“”‘’«»]+|["'“”‘’«»]+$/g, ''),
  );
  return t || undefined;
}

/** The one-shot request for a title. Kept short: only the start of each message is sent. */
export function titlePrompt(userText: string, assistantText: string): string {
  const cut = (s: string): string => (s.length > 1500 ? `${s.slice(0, 1500)}…` : s);
  return [
    `Give this chat a short title of at most ${MAX_TITLE_WORDS} words.`,
    'Answer with the title only: no quotes, no punctuation at the end.',
    '',
    `User: ${cut(userText)}`,
    '',
    `Assistant: ${cut(assistantText)}`,
  ].join('\n');
}

/** `2026-11-28-0915-analyse-discount-rules` (local time, no extension). */
export function sessionFileBase(created: Date, title: string): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  const stamp = Number.isNaN(created.getTime())
    ? '0000-00-00-0000'
    : `${created.getFullYear()}-${p(created.getMonth() + 1)}-${p(created.getDate())}-${p(created.getHours())}${p(created.getMinutes())}`;
  let slug = slugify(title, 200);
  if (slug.length > TITLE_SLUG_MAX) {
    const cut = slug.lastIndexOf('-', TITLE_SLUG_MAX);
    slug = slug.slice(0, cut > 0 ? cut : TITLE_SLUG_MAX);
  }
  return `${stamp}-${slug || 'session'}`;
}

function limitWords(s: string): string {
  const words = s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
  const t = words
    .slice(0, MAX_TITLE_WORDS)
    .join(' ')
    .replace(/[\s.,;:!?…-]+$/u, '');
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : '';
}
