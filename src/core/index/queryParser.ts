// Search filter syntax (S-34, build prompt section 6). Pure, no I/O, no
// vscode import. Used by the index worker (searchQuery.ts), the search
// QuickPick (to show the active filters), the tree filter and the board
// search (S-16).
//
//   project:shop label:backend phase:"In Review" provider:claude in:archive
//   before:2026-10-01 after:2026-09-01 SHOP-482 rounding
//
// - `project:` slug or display-name prefix, case-insensitive.
// - `label:` exact label name, case-insensitive.
// - `phase:` part of the phase name, case-insensitive (`phase:review` finds
//   "In Review"). Quotes allow spaces: `phase:"In Review"`.
// - `provider:` session provider: `copilot`, `claude` / `claude-code`, `echo`.
//   Only sessions have one, so it limits results to sessions.
// - `in:archive` only archived content (otherwise archived content ranks lower).
// - `before:YYYY-MM-DD` updated strictly before that day, `after:YYYY-MM-DD`
//   updated strictly after it (UTC days, compared with the ISO `updated`).
// - A ticket key (`SHOP-482`: upper-case letters, digits, a dash, a number)
//   is a key filter: the item with that key, its sessions and context files.
// - Several values of one filter are alternatives (`project:a project:b`),
//   except `label:` which requires all of them. Different filters AND.
// - Anything else is text, including unknown `foo:bar`, an invalid date or
//   `in:` with another value. A known filter with an empty value (`label:`
//   while typing) is dropped.

export interface SearchFilters {
  /** Lower-case prefixes of a project slug or name. */
  readonly projects?: readonly string[];
  /** Lower-case label names (all required). */
  readonly labels?: readonly string[];
  /** Lower-case parts of a phase name. */
  readonly phases?: readonly string[];
  /** Normalized provider ids (`copilot`, `claude-code`, `echo`, ...). */
  readonly providers?: readonly string[];
  /** Upper-case ticket keys. */
  readonly keys?: readonly string[];
  /** `in:archive`: only archived content. */
  readonly archivedOnly?: boolean;
  /** `YYYY-MM-DD`: updated before this day. */
  readonly before?: string;
  /** `YYYY-MM-DD`: updated after this day. */
  readonly after?: string;
}

export interface ParsedQuery {
  /** The free text, filters removed, single-spaced. */
  readonly text: string;
  readonly filters: SearchFilters;
}

export const KEY_TOKEN = /^[A-Z][A-Z0-9]+-\d+$/;

const PROVIDER_ALIASES: Record<string, string> = {
  claude: 'claude-code',
  claudecode: 'claude-code',
  'claude-code': 'claude-code',
  anthropic: 'claude-code',
  copilot: 'copilot',
  github: 'copilot',
  lm: 'copilot',
  echo: 'echo',
};

/** `name:"quoted value"`, `"quoted text"`, or a plain token. */
const TOKEN = /([A-Za-z]+):"([^"]*)"?|"([^"]*)"?|(\S+)/g;

export function parseQuery(input: string): ParsedQuery {
  const text: string[] = [];
  const projects: string[] = [];
  const labels: string[] = [];
  const phases: string[] = [];
  const providers: string[] = [];
  const keys: string[] = [];
  let archivedOnly = false;
  let before: string | undefined;
  let after: string | undefined;

  for (const m of input.matchAll(TOKEN)) {
    let name: string | undefined;
    let value: string;
    if (m[1] !== undefined) {
      name = m[1];
      value = m[2] ?? '';
    } else if (m[3] !== undefined) {
      if (m[3].trim()) text.push(m[3].trim());
      continue;
    } else {
      const raw = m[4] ?? '';
      const colon = raw.indexOf(':');
      if (colon > 0 && /^[A-Za-z]+$/.test(raw.slice(0, colon))) {
        name = raw.slice(0, colon);
        value = raw.slice(colon + 1);
      } else {
        if (KEY_TOKEN.test(raw)) keys.push(raw);
        else text.push(raw);
        continue;
      }
    }
    const v = value.trim();
    const lower = v.toLowerCase();
    switch (name.toLowerCase()) {
      case 'project':
        if (v) projects.push(lower);
        continue;
      case 'label':
        if (v) labels.push(lower);
        continue;
      case 'phase':
        if (v) phases.push(lower);
        continue;
      case 'provider':
        if (v) providers.push(PROVIDER_ALIASES[lower] ?? lower);
        continue;
      case 'in':
        if (!v) continue;
        if (lower === 'archive' || lower === 'archived') {
          archivedOnly = true;
          continue;
        }
        break;
      case 'before':
      case 'after': {
        if (!v) continue;
        if (!isDay(v)) break;
        if (name.toLowerCase() === 'before') before = v;
        else after = v;
        continue;
      }
      default:
        break;
    }
    // Unknown filter or invalid value: plain text, as typed.
    text.push(m[1] !== undefined ? `${m[1]}:${m[2] ?? ''}` : (m[4] ?? ''));
  }

  const filters: { -readonly [K in keyof SearchFilters]: SearchFilters[K] } = {};
  if (projects.length) filters.projects = unique(projects);
  if (labels.length) filters.labels = unique(labels);
  if (phases.length) filters.phases = unique(phases);
  if (providers.length) filters.providers = unique(providers);
  if (keys.length) filters.keys = unique(keys);
  if (archivedOnly) filters.archivedOnly = true;
  if (before) filters.before = before;
  if (after) filters.after = after;
  return { text: text.join(' '), filters };
}

export function hasFilters(f: SearchFilters): boolean {
  return Object.keys(f).length > 0;
}

/** The active filters in query syntax, e.g. `project:shop · label:backend · in:archive`. */
export function describeFilters(f: SearchFilters): string {
  const q = (v: string): string => (/\s/.test(v) ? `"${v}"` : v);
  const parts: string[] = [];
  for (const v of f.keys ?? []) parts.push(v);
  for (const v of f.projects ?? []) parts.push(`project:${q(v)}`);
  for (const v of f.labels ?? []) parts.push(`label:${q(v)}`);
  for (const v of f.phases ?? []) parts.push(`phase:${q(v)}`);
  for (const v of f.providers ?? []) parts.push(`provider:${v}`);
  if (f.archivedOnly) parts.push('in:archive');
  if (f.after) parts.push(`after:${f.after}`);
  if (f.before) parts.push(`before:${f.before}`);
  return parts.join(' · ');
}

/** The day after `YYYY-MM-DD` (for `after:`, which excludes the day itself). */
export function nextDay(day: string): string {
  const t = Date.parse(`${day}T00:00:00Z`) + 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

function isDay(v: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const t = Date.parse(`${v}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === v;
}

function unique(list: string[]): string[] {
  return [...new Set(list)];
}
