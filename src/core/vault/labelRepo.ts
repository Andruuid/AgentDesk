// Labels (S-08), vault format v1. No vscode import.
//
// `agentdesk.json` `labels[]` = `{ name, color }`, color a PALETTE name.
// Items reference labels by name in `item.md` `labels: [backend]`. Names
// compare case-insensitively (trimmed, inner whitespace collapsed); the
// spelling in `agentdesk.json` wins. A name in an item that is not in
// `agentdesk.json` is an "unknown" label: shown in a neutral color, never
// dropped.
//
// Every change of `agentdesk.json` is a read-modify-write through
// `updateVaultConfig` (vault lock). Rename and delete also touch every
// `item.md` using the label (bulkItemUpdate). The order makes a partial
// failure safe to rerun:
// - rename: add/keep the new name → update items → drop the old name only
//   if every item succeeded;
// - delete: update items → drop the name only if every item succeeded.

import { paletteColor } from '../model/projectColors';
import { bulkUpdateItems, type BulkResult, type BulkTarget } from './bulkItemUpdate';
import { updateItem, type ItemEntry } from './itemRepo';
import { PALETTE, type Label, type PaletteColor } from './vaultConfig';
import { VaultWriteError, updateVaultConfig, type VaultWriteDeps } from './vaultWriter';

export const MAX_LABEL_LENGTH = 40;

/** Trimmed name with inner whitespace collapsed. */
export function normalizeLabelName(name: string): string {
  return name.trim().replace(/\s+/g, ' ');
}

/** Case-insensitive key of a label name. */
export function labelKey(name: string): string {
  return normalizeLabelName(name).toLowerCase();
}

export function sameLabel(a: string, b: string): boolean {
  return labelKey(a) === labelKey(b);
}

/** Why `name` is not a valid label name; undefined when it is. */
export function validateLabelName(name: string): string | undefined {
  const n = normalizeLabelName(name);
  if (!n) return 'Enter a label name.';
  if (n.length > MAX_LABEL_LENGTH) return `Use at most ${MAX_LABEL_LENGTH} characters.`;
  if (/[,[\]{}]/.test(n)) return 'Commas and brackets are not allowed in label names.';
  return undefined;
}

export function findLabel(labels: readonly Label[], name: string): Label | undefined {
  const key = labelKey(name);
  return labels.find((l) => labelKey(l.name) === key);
}

/**
 * Palette color of a label, undefined for a neutral color: unknown label,
 * no color, or a color that is not in PALETTE.
 */
export function labelColor(labels: readonly Label[], name: string): PaletteColor | undefined {
  return paletteColor(findLabel(labels, name)?.color);
}

/** Item ids whose front-matter lists `name` (from the catalog; archived included). */
export function itemsWithLabel(items: readonly ItemEntry[], name: string): ItemEntry[] {
  const key = labelKey(name);
  return items.filter((i) => i.item?.labels.some((l) => labelKey(l) === key));
}

/** Names used by items but missing from `agentdesk.json` (first spelling seen), sorted. */
export function unknownLabels(labels: readonly Label[], items: readonly ItemEntry[]): string[] {
  const known = new Set(labels.map((l) => labelKey(l.name)));
  const found = new Map<string, string>();
  for (const i of items) {
    for (const l of i.item?.labels ?? []) {
      const k = labelKey(l);
      if (k && !known.has(k) && !found.has(k)) found.set(k, normalizeLabelName(l));
    }
  }
  return [...found.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

// ---------------------------------------------------------------- pure list edits

/** `list` with `from` replaced by `to` (case-insensitive), duplicates removed, order kept. */
export function renameInList(list: readonly string[], from: string, to: string): string[] {
  return dedupe(list.map((l) => (sameLabel(l, from) ? normalizeLabelName(to) : l)));
}

/** `list` without `name` (case-insensitive). */
export function removeFromList(list: readonly string[], name: string): string[] {
  return list.filter((l) => !sameLabel(l, name));
}

/** Duplicates (case-insensitive) and blanks removed, first spelling kept. */
export function dedupe(list: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const l of list) {
    const k = labelKey(l);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(l);
  }
  return out;
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

// ---------------------------------------------------------------- agentdesk.json

function checkColor(color: string | undefined): PaletteColor | undefined {
  if (color === undefined || color === '') return undefined;
  const c = paletteColor(color);
  if (!c) throw new VaultWriteError(`Unknown color "${color}". Use one of: ${PALETTE.join(', ')}.`);
  return c;
}

function checkName(name: string): string {
  const problem = validateLabelName(name);
  if (problem) throw new VaultWriteError(problem);
  return normalizeLabelName(name);
}

/**
 * Adds a label to `agentdesk.json`. An existing label of that name (any case)
 * is returned unchanged, so two windows creating the same label get one.
 */
export async function createLabel(
  root: string,
  name: string,
  color: string | undefined,
  deps: VaultWriteDeps,
): Promise<Label> {
  const n = checkName(name);
  const c = checkColor(color);
  let result: Label | undefined;
  await updateVaultConfig(
    root,
    (config) => {
      result = findLabel(config.labels, n);
      if (result) return;
      result = c ? { name: n, color: c } : { name: n };
      config.labels.push(result);
    },
    deps,
  );
  return result!;
}

/** Sets a label's color (`''`/undefined removes it). Throws when the label is not in `agentdesk.json`. */
export async function recolorLabel(
  root: string,
  name: string,
  color: string | undefined,
  deps: VaultWriteDeps,
): Promise<void> {
  const c = checkColor(color);
  await updateVaultConfig(
    root,
    (config) => {
      const label = findLabel(config.labels, name);
      if (!label) throw new VaultWriteError(`The label "${name}" is not in agentdesk.json.`);
      if (c) label.color = c;
      else delete label.color;
    },
    deps,
  );
}

// ---------------------------------------------------------------- items

/** Sets `labels` of one `item.md` (deduped). Body stays byte-for-byte. */
export async function setItemLabels(
  file: string,
  labels: readonly string[],
  deps: VaultWriteDeps,
  now: Date = new Date(),
): Promise<void> {
  await updateItem(file, { labels: dedupe(labels.map(normalizeLabelName)) }, deps, now);
}

export interface LabelChangeResult extends BulkResult {
  /** True when `agentdesk.json` is finished too (the old name is gone). False after item failures: rerun. */
  readonly configDone: boolean;
}

/**
 * Renames `from` to `to` in `agentdesk.json` and in every target `item.md`.
 * Renaming onto an existing label merges into it (its color wins). Targets
 * come from the catalog (`itemsWithLabel`); each file is re-read, so a stale
 * catalog only costs a no-op. Safe to rerun after a partial failure.
 */
export async function renameLabel(
  root: string,
  from: string,
  to: string,
  targets: readonly BulkTarget[],
  deps: VaultWriteDeps,
  now: Date = new Date(),
): Promise<LabelChangeResult> {
  const newName = checkName(to);
  const caseOnly = sameLabel(from, newName);
  // 1. Make sure the new name exists (with the old color) before items use it.
  await updateVaultConfig(
    root,
    (config) => {
      const old = findLabel(config.labels, from);
      if (caseOnly) {
        if (old) old.name = newName;
        return;
      }
      if (findLabel(config.labels, newName)) return;
      const label: Label = old?.color ? { name: newName, color: old.color } : { name: newName };
      const i = old ? config.labels.indexOf(old) : -1;
      if (i >= 0) config.labels.splice(i + 1, 0, label);
      else config.labels.push(label);
    },
    deps,
  );
  // 2. Items.
  const result = await bulkUpdateItems(
    targets,
    (fm) => {
      const next = renameInList(fm.labels, from, newName);
      return sameList(next, fm.labels) ? undefined : { labels: next };
    },
    deps,
    now,
  );
  // 3. Drop the old name only when no item still uses it.
  if (result.failed.length || caseOnly) return { ...result, configDone: result.failed.length === 0 };
  await updateVaultConfig(
    root,
    (config) => {
      config.labels = config.labels.filter((l) => !sameLabel(l.name, from));
    },
    deps,
  );
  return { ...result, configDone: true };
}

/** Removes `name` from every target `item.md`, then from `agentdesk.json` if all succeeded. Safe to rerun. */
export async function deleteLabel(
  root: string,
  name: string,
  targets: readonly BulkTarget[],
  deps: VaultWriteDeps,
  now: Date = new Date(),
): Promise<LabelChangeResult> {
  const result = await bulkUpdateItems(
    targets,
    (fm) => {
      const next = removeFromList(fm.labels, name);
      return next.length === fm.labels.length ? undefined : { labels: next };
    },
    deps,
    now,
  );
  if (result.failed.length) return { ...result, configDone: false };
  await updateVaultConfig(
    root,
    (config) => {
      config.labels = config.labels.filter((l) => !sameLabel(l.name, name));
    },
    deps,
  );
  return { ...result, configDone: true };
}
