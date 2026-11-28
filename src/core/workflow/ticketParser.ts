// Ticket text from the clipboard (S-28, build prompt 7.1). Pure, no vscode.
//
// Finds the first Jira-style key (`SHOP-482`); a key at the start of a line
// wins over one earlier in running text. The title is the rest of that line
// after the key, without separators (` - `, `:`, `|`, `]`). No key: no
// title either, the UI asks (prefilled with `firstLine`).

/** A Jira-style key: upper-case project part, `-`, number. */
export const TICKET_KEY_PATTERN = /(?<![A-Za-z0-9_-])[A-Z][A-Z0-9]+-\d+(?![A-Za-z0-9_])/;

/** Longest title taken from the text; longer ones are cut at a word. */
export const TICKET_TITLE_MAX = 200;

export interface ParsedTicket {
  readonly key: string | undefined;
  /** Title from the key's line; undefined when the UI must ask. */
  readonly title: string | undefined;
  /** First non-empty line (trimmed, ≤ TICKET_TITLE_MAX), to prefill the title prompt. */
  readonly firstLine: string | undefined;
}

export function parseTicket(text: string): ParsedTicket {
  const lines = text
    .replace(/^\uFEFF/, '')
    .split(/\r\n|\r|\n/)
    .map((l) => l.trim());
  const first = lines.find((l) => l.length > 0);
  const firstLine = first ? clip(first) : undefined;

  const global = new RegExp(TICKET_KEY_PATTERN.source, 'g');
  let atStart: { key: string; rest: string } | undefined;
  let anywhere: { key: string; rest: string } | undefined;
  for (const line of lines) {
    for (const m of line.matchAll(global)) {
      const hit = { key: m[0], rest: line.slice(m.index + m[0].length) };
      anywhere ??= hit;
      // "SHOP-482 …" or "[SHOP-482] …" count as the start of the line.
      if (/^[[(]?$/.test(line.slice(0, m.index).trim())) {
        atStart = hit;
        break;
      }
    }
    if (atStart) break;
  }
  const hit = atStart ?? anywhere;
  if (!hit) return { key: undefined, title: undefined, firstLine };
  const title = cleanTitle(hit.rest);
  return { key: hit.key, title: title || undefined, firstLine };
}

/** Strips leading/trailing separators and brackets: `] - Title |` → `Title`. */
export function cleanTitle(rest: string): string {
  return clip(
    rest
      .replace(/^[\s\])}:|\-–—·•]+/, '')
      .replace(/[\s:|\-–—·•]+$/, '')
      .replace(/\s+/g, ' '),
  );
}

function clip(s: string): string {
  if (s.length <= TICKET_TITLE_MAX) return s;
  const cut = s.slice(0, TICKET_TITLE_MAX);
  const space = cut.lastIndexOf(' ');
  return (space > TICKET_TITLE_MAX / 2 ? cut.slice(0, space) : cut).trimEnd();
}
