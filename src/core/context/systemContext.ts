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
  /** All pinned files together (S-13); later pins are cut first. */
  readonly pinned: number;
  /** `handoff.md` of the item (S-26). */
  readonly handoff: number;
  /** Cap on the whole rendered context. */
  readonly total: number;
}

export const DEFAULT_BUDGETS: ContextBudgets = {
  item: 1_000,
  notes: 8_000,
  contextFiles: 2_000,
  pinned: 16_000,
  handoff: 6_000,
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

/** A pinned file read for the system context (S-13; core/context/pins.ts reads them). */
export interface PinnedText {
  /** Display path (`context/ticket.md`, `shop-api/docs/pricing.md`). */
  readonly label: string;
  /** Absolute path, named for binary files so the agent can open them itself. */
  readonly file: string;
  /** File text; undefined for a binary file. */
  readonly text: string | undefined;
  /** True when `text` is only the start of the file. */
  readonly cut: boolean;
}

/** Placeholder for a pin that got no room at all. */
export const PIN_OMITTED_MARKER = '[… omitted: over the pinned-files budget]';
/** Appended to a pinned file that was only read in part. */
export const PIN_REST_MARKER = '[… truncated: the rest of the file is not included]';

/**
 * One section per pinned file, in pin order, sharing `budget` characters.
 * Pins are filled front to back, so when the total is over budget the later
 * pins are truncated with a marker (and the ones after that keep only an
 * omitted marker). Missing pins are not passed in, so they are skipped.
 */
export function pinnedSections(pins: readonly PinnedText[], budget: number = DEFAULT_BUDGETS.pinned): ContextSection[] {
  let left = budget;
  return pins.map((p, i): ContextSection => {
    // Keep room for an omitted marker for each pin after this one.
    const avail = left - (pins.length - i - 1) * PIN_OMITTED_MARKER.length;
    let body: string;
    if (p.text === undefined) {
      body = `(Binary file, not included. It is at ${p.file}.)`;
    } else {
      const text = normalize(p.text).replace(/\n+$/, '');
      const fence = '`'.repeat(Math.max(3, longestRun(text, '`') + 1));
      const room = avail - fence.length * 2 - 2; // opening and closing fence lines
      const full = p.cut ? `${text}\n${PIN_REST_MARKER}` : text;
      body = room < 80 ? PIN_OMITTED_MARKER : `${fence}\n${truncate(full, room).text}\n${fence}`;
    }
    if (body.length > avail) body = PIN_OMITTED_MARKER;
    left = Math.max(0, left - body.length);
    return { id: `pinned:${p.label}`, heading: `Pinned file: ${p.label}`, body, budget: body.length };
  });
}

function longestRun(text: string, ch: string): number {
  let best = 0;
  let run = 0;
  for (const c of text) {
    run = c === ch ? run + 1 : 0;
    if (run > best) best = run;
  }
  return best;
}

/**
 * S-26: the item's `handoff.md` (body without front-matter, see
 * core/workflow/handoff.ts) as a section; undefined when it is empty. It
 * comes right after the item's own sections, before pins, so the total
 * budget cuts pins first.
 */
export function handoffSection(
  body: string,
  from: { sessionTitle?: string; created?: string } = {},
  budget: number = DEFAULT_BUDGETS.handoff,
): ContextSection | undefined {
  const text = normalize(body).trim();
  if (!text) return undefined;
  const when = from.created ? ` on ${from.created.slice(0, 10)}` : '';
  const intro = from.sessionTitle
    ? `Where the last session ("${from.sessionTitle}"${when}) left off:\n\n`
    : 'Where the last session left off:\n\n';
  return { id: 'handoff', heading: 'Handoff from the last session', body: intro + text, budget };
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
