// Branch → work item (S-29, build prompt 7.2). Pure, no vscode.
//
// An item whose `branch` equals the checked-out branch wins. Otherwise an
// item whose key appears in the branch name as a whole token
// (case-insensitive: `feature/SHOP-482-x`, `shop-482`, `bugfix/SHOP-482`).
// Several candidates: an item of a project that lists this repo in
// `repos[]` first, then the most recently updated, then the id (stable).
// No match but an upper-case key in the branch (`feature/SHOP-500-refunds`)
// and no item at all with that key, archived ones included: `unknown-key`,
// so the UI can offer to create it.

import type { ItemEntry } from '../vault/itemRepo';
import { pathKey } from '../vault/sessionRepo';

export type BranchMatch =
  | { readonly kind: 'item'; readonly item: ItemEntry; readonly by: 'branch' | 'key' }
  | { readonly kind: 'unknown-key'; readonly key: string; readonly title: string }
  | { readonly kind: 'none' };

export interface BranchMatchInput {
  /** Branch name as git reports it (`refs/heads/` is stripped). */
  readonly branch: string;
  /** Root of the repository the branch is checked out in. */
  readonly repoPath?: string;
  /** All catalog items; archived and unreadable ones are never matched. */
  readonly items: readonly ItemEntry[];
  /** `repos[]` of a project. */
  readonly reposOf: (projectSlug: string) => readonly string[];
  readonly platform?: NodeJS.Platform;
}

/**
 * Keys found in branch names: TICKET_KEY_PATTERN (S-28), but bounded by
 * any non-alphanumeric character, so `bugfix-SHOP-500` and `x_SHOP-500` count.
 */
const BRANCH_KEY_PATTERN = /(?<![A-Za-z0-9])[A-Z][A-Z0-9]+-\d+(?![A-Za-z0-9])/g;

export function matchBranch(input: BranchMatchInput): BranchMatch {
  const branch = input.branch.trim().replace(/^refs\/heads\//, '');
  if (!branch) return { kind: 'none' };
  const live = input.items.filter((i) => !i.archived && !i.warning);

  const byBranch = live.filter((i) => i.item?.branch?.trim().replace(/^refs\/heads\//, '') === branch);
  if (byBranch.length) return { kind: 'item', item: best(byBranch, input), by: 'branch' };

  const byKey = live.filter((i) => i.key && keyInBranch(i.key, branch));
  if (byKey.length) return { kind: 'item', item: best(byKey, input), by: 'key' };

  const known = new Set(input.items.map((i) => i.key?.toUpperCase()).filter(Boolean));
  for (const m of branch.matchAll(BRANCH_KEY_PATTERN)) {
    if (known.has(m[0].toUpperCase())) continue;
    return { kind: 'unknown-key', key: m[0], title: titleAfter(branch.slice(m.index + m[0].length)) };
  }
  return { kind: 'none' };
}

/** Whether `key` occurs in `branch` as a whole token, ignoring case. */
export function keyInBranch(key: string, branch: string): boolean {
  const k = key.trim();
  if (!k) return false;
  const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, 'i').test(branch);
}

/** `-checkout-discount_codes` → `Checkout discount codes` ('' when nothing is left). */
export function titleAfter(rest: string): string {
  const words = rest
    .split(/[-_/.\s]+/)
    .map((w) => w.trim())
    .filter(Boolean)
    .join(' ');
  return words ? words[0]!.toUpperCase() + words.slice(1) : '';
}

function best(candidates: readonly ItemEntry[], input: BranchMatchInput): ItemEntry {
  const repo = input.repoPath ? pathKey(input.repoPath, input.platform) : undefined;
  const inRepo = (i: ItemEntry): number =>
    repo && input.reposOf(i.projectSlug).some((r) => r.trim() && pathKey(r.trim(), input.platform) === repo) ? 1 : 0;
  const updated = (i: ItemEntry): number => {
    const t = Date.parse(String(i.item?.updated ?? i.item?.created ?? ''));
    return Number.isNaN(t) ? 0 : t;
  };
  return [...candidates].sort(
    (a, b) => inRepo(b) - inRepo(a) || updated(b) - updated(a) || a.id.localeCompare(b.id),
  )[0]!;
}
