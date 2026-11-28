// Quick switcher target (S-30, build prompt 7.3). Pure, no vscode import.
//
// Decides what picking a work item does:
// - the item's `worktree` exists → that folder;
// - else the project's first repo; with an item `branch` that branch is
//   checked out there first (the caller asks before checking out over a
//   dirty tree and shows git's message when it fails);
// - neither → nothing to open; the item and its last session open here.
// A target folder already open in this window (case/separator-insensitive
// on Windows) means no reload: the session opens right away. Otherwise the
// folder opens in this window, or in a new one when this window has a
// running or needs-input session ("Several windows, one vault", rule 5).

import { findPhase, type Phase } from '../model/phases';
import { compareItems, type ItemEntry } from '../vault/itemRepo';
import { pathKey } from '../vault/sessionRepo';
import { donePhase } from './autoArchive';

export interface SwitchInput {
  /** Item front-matter `worktree` / `branch`, raw. */
  readonly worktree?: string;
  readonly branch?: string;
  /** True when `worktree` is an existing folder. */
  readonly worktreeExists: boolean;
  /** Project `repos[]`; only the first non-empty one is used. */
  readonly repos: readonly string[];
  /** True when that repo folder exists. */
  readonly repoExists: boolean;
  /** Workspace folders open in this window. */
  readonly openFolders: readonly string[];
  /** This window owns a running or needs-input session. */
  readonly hasLiveSession: boolean;
  readonly platform?: NodeJS.Platform;
}

export interface Checkout {
  readonly repo: string;
  readonly branch: string;
}

export type SwitchPlan =
  /** Target already open here (or no folder to open): no reload. */
  | { readonly kind: 'here'; readonly folder: string | undefined; readonly checkout?: Checkout }
  /** Open `folder`, after `checkout` if present. */
  | { readonly kind: 'open'; readonly folder: string; readonly newWindow: boolean; readonly checkout?: Checkout }
  /** The project's repo folder is missing. */
  | { readonly kind: 'missing'; readonly folder: string };

export function planSwitch(input: SwitchInput): SwitchPlan {
  const platform = input.platform ?? process.platform;
  const isOpen = (folder: string): boolean =>
    input.openFolders.some((f) => pathKey(f, platform) === pathKey(folder, platform));
  const target = (folder: string, checkout?: Checkout): SwitchPlan =>
    isOpen(folder)
      ? { kind: 'here', folder, ...(checkout ? { checkout } : {}) }
      : { kind: 'open', folder, newWindow: input.hasLiveSession, ...(checkout ? { checkout } : {}) };

  const worktree = input.worktree?.trim();
  if (worktree && input.worktreeExists) return target(worktree);

  const repo = input.repos.map((r) => r.trim()).find(Boolean);
  if (!repo) return { kind: 'here', folder: undefined };
  if (!input.repoExists) return { kind: 'missing', folder: repo };
  const branch = input.branch?.trim();
  return target(repo, branch ? { repo, branch } : undefined);
}

/** What the switcher lists: live, valid items whose phase is not Done; most recently updated first. */
export function switchableItems(items: readonly ItemEntry[], phases: readonly Phase[]): ItemEntry[] {
  const done = donePhase(phases);
  return items
    .filter((i) => !i.archived && !i.warning && !(done && findPhase(phases, i.phase) === done))
    .sort(
      (a, b) =>
        (b.item?.updated ?? b.item?.created ?? '').localeCompare(a.item?.updated ?? a.item?.created ?? '') ||
        compareItems(a, b),
    );
}
