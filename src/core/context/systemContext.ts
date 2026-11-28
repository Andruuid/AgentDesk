// System context of a session in a work item (S-20). Pure: no fs, no vscode.
//
// The context is a list of sections, each with its own character budget.
// A section over its budget is cut with a truncation marker; the whole
// context has a total budget on top. Later slices add sections without
// restructuring: S-13 pinned files (`pinnedSections`), S-26 `handoff.md` —
// they build `ContextSection`s and pass them as `extra` to
// `buildSystemContext`, or call `renderSections` with their own list.
//
// Budgets are in characters (≈ 4 per token), cheap to apply before any
// tokenizer is available.

export interface ContextSection {
  /** Stable id (`item`, `notes`, `contextFiles`; later `pinned:<path>`, `handoff`). */
  readonly id: string;
  /** Markdown heading text, without `#`. */
  readonly heading: string;
  readonly body: string;
  /** Max characters of `body`; longer bodies are truncated with a marker. */
  readonly budget: number;
}

export interface ItemContextInput {
  readonly projectName?: string;
  readonly key?: string;
  readonly title: string;
  readonly phase?: string;
  /** Body of `item.md` (the user's notes). */
  readonly notes?: string;
  /** File names in the item's `context/` folder. */
  readonly contextFiles?: readonly string[];
  /** Absolute path of `context/`, shown so the agent knows where to read. */
  readonly contextDir?: string;
}

export interface ContextBudgets {
  readonly item: number;
  readonly notes: number;
  readonly contextFiles: number;
  /** Cap on the whole rendered context. */
  readonly total: number;
}

export const DEFAULT_BUDGETS: ContextBudgets = {
  item: 1_000,
  notes: 8_000,
  contextFiles: 2_000,
  total: 32_000,
};

/** Appended where text was cut. */
export function truncationMarker(omitted: number): string {
  return `[… truncated: ${omitted.toLocaleString('en-US')} more characters]`;
}

/** Cuts `text` to at most `budget` characters including the marker; prefers a line break to cut at. */
export function truncate(text: string, budget: number): { text: string; truncated: boolean } {
  if (text.length <= budget) return { text, truncated: false };
  // Reserve room for the marker (its length depends on the number; take the worst case).
  const room = Math.max(0, budget - truncationMarker(text.length).length - 1);
  let cut = text.slice(0, room);
  const nl = cut.lastIndexOf('\n');
  if (nl > room * 0.8) cut = cut.slice(0, nl);
  cut = cut.trimEnd();
  return { text: `${cut}\n${truncationMarker(text.length - cut.length)}`, truncated: true };
}

/** A list, one entry per line, cut by whole entries with "… and N more". */
export function listBody(entries: readonly string[], budget: number): string {
  const lines: string[] = [];
  let used = 0;
  for (let i = 0; i < entries.length; i++) {
    const line = `- ${entries[i]}`;
    const more = `[… and ${entries.length - i} more]`;
    if (used + line.length + 1 > budget - more.length - 1) {
      lines.push(more);
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}

/** The sections of a work item: item facts, notes, context file names. Empty parts are left out. */
export function itemContextSections(
  input: ItemContextInput,
  budgets: ContextBudgets = DEFAULT_BUDGETS,
): ContextSection[] {
  const facts: string[] = [];
  if (input.projectName) facts.push(`Project: ${input.projectName}`);
  if (input.key) facts.push(`Key: ${input.key}`);
  facts.push(`Title: ${input.title}`);
  if (input.phase) facts.push(`Phase: ${input.phase}`);
  const sections: ContextSection[] = [
    { id: 'item', heading: 'Work item', body: facts.join('\n'), budget: budgets.item },
  ];
  const notes = normalize(input.notes ?? '').trim();
  if (notes) sections.push({ id: 'notes', heading: 'Notes', body: notes, budget: budgets.notes });
  const files = input.contextFiles ?? [];
  if (files.length) {
    const where = input.contextDir ? `These files are in ${input.contextDir} and can be read:\n` : '';
    sections.push({
      id: 'contextFiles',
      heading: 'Context files',
      body: where + listBody(files, budgets.contextFiles - where.length),
      budget: budgets.contextFiles,
    });
  }
  return sections;
}

/** Renders sections as markdown; each is cut to its budget, the result to `total`. */
export function renderSections(sections: readonly ContextSection[], total: number = DEFAULT_BUDGETS.total): string {
  const parts = sections
    .filter((s) => s.body.trim())
    .map((s) => `## ${s.heading}\n${truncate(normalize(s.body), s.budget).text}`);
  if (!parts.length) return '';
  const intro = 'You are helping with the work item described below.';
  return truncate([intro, ...parts].join('\n\n'), total).text;
}

/** The system context of a session in a work item; `extra` sections come after the item's own. */
export function buildSystemContext(
  input: ItemContextInput,
  extra: readonly ContextSection[] = [],
  budgets: ContextBudgets = DEFAULT_BUDGETS,
): string {
  return renderSections([...itemContextSections(input, budgets), ...extra], budgets.total);
}

function normalize(s: string): string {
  return s.replace(/\r\n?/g, '\n');
}
