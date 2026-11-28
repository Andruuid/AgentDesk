// Active work item follows the current branch (S-29, build prompt 7.2).
//
// The git watcher reports branch changes per repository; each one is
// matched (core/workflow/branchMatcher) against the catalog and the match
// becomes the active item. The last branch seen per repository is kept in
// workspaceState: a branch equal to it (reload, unrelated repo state
// changes) changes nothing, so a manual active choice stays until the
// branch really changes. With several repositories the last change wins.
//
// A branch with a key but no work item offers "Create work item SHOP-500?"
// once per branch change; "Don't ask for this branch" is stored in
// workspaceState. Create asks for the project (the repo's project first)
// and the title (prefilled from the branch), then creates the item with
// key, title and `branch`, and makes it active.

import * as vscode from 'vscode';
import { initialPhase } from '../../core/model/phases';
import { createItem } from '../../core/vault/itemRepo';
import { pathKey } from '../../core/vault/sessionRepo';
import { itemFolderName } from '../../core/vault/slug';
import type { ProjectEntry } from '../../core/vault/vaultReader';
import { matchBranch } from '../../core/workflow/branchMatcher';
import { type BranchChange, GitExtensionWatcher } from '../git/gitExtensionWatcher';
import type { Feature, FeatureContext } from './index';
import { configuredPhases, deps, showLocked, write } from './items';

/** `{ [pathKey(repo)]: branch | null }` — the last branch seen per repository. */
export const LAST_BRANCH_STATE_KEY = 'agentdesk.branchDetection.lastBranch';
/** Branch names for which "Create work item?" is not offered again. */
export const DONT_ASK_STATE_KEY = 'agentdesk.branchDetection.dontAsk';

export const branchDetectionFeature: Feature = {
  id: 'branchDetection',
  activate(ctx) {
    const watcher = new GitExtensionWatcher(ctx.log);
    // Changes are handled one at a time, in order, so the last one wins.
    let queue: Promise<void> = Promise.resolve();
    ctx.extension.subscriptions.push(
      watcher,
      watcher.onDidChangeBranch((change) => {
        queue = queue
          .then(() => onBranch(ctx, change))
          .catch((err: unknown) => ctx.log.error('Branch detection failed', err));
      }),
    );
    // Not awaited: activating the git extension must not hold up the others.
    void watcher.start();
  },
};

async function onBranch(ctx: FeatureContext, change: BranchChange): Promise<void> {
  const state = ctx.extension.workspaceState;
  const repoKey = pathKey(change.repoPath);
  const seen = { ...state.get<Record<string, string | null>>(LAST_BRANCH_STATE_KEY, {}) };
  const branch = change.branch ?? null;
  if (seen[repoKey] === branch) return;
  seen[repoKey] = branch;
  await state.update(LAST_BRANCH_STATE_KEY, seen);
  if (!change.branch) return;

  await ctx.catalog.ready();
  const match = matchBranch({
    branch: change.branch,
    repoPath: change.repoPath,
    items: ctx.catalog.allItems(),
    reposOf: (slug) => ctx.catalog.project(slug)?.project?.repos ?? [],
  });
  if (match.kind === 'item') {
    ctx.log.info(`Branch ${change.branch} in ${change.repoPath}: active work item ${match.item.id} (by ${match.by}).`);
    await ctx.activeItem.set(match.item.id);
    return;
  }
  // Not awaited: an open notification must not hold up later branch changes.
  if (match.kind === 'unknown-key')
    void offerCreate(ctx, change, match.key, match.title).catch((err: unknown) =>
      ctx.log.error('Create work item from branch failed', err),
    );
}

async function offerCreate(ctx: FeatureContext, change: BranchChange, key: string, title: string): Promise<void> {
  const branch = change.branch!;
  const state = ctx.extension.workspaceState;
  if (state.get<string[]>(DONT_ASK_STATE_KEY, []).includes(branch)) return;
  if (!ctx.catalog.projects().some((p) => !p.warning)) return;

  const create = 'Create';
  const dontAsk = "Don't ask for this branch";
  const choice = await vscode.window.showInformationMessage(
    `AgentDesk: branch ${branch} has no work item. Create work item ${key}?`,
    create,
    dontAsk,
  );
  if (choice === dontAsk) {
    const list = state.get<string[]>(DONT_ASK_STATE_KEY, []);
    if (!list.includes(branch)) await state.update(DONT_ASK_STATE_KEY, [...list, branch]);
    return;
  }
  if (choice !== create) return;
  if (!ctx.writeLock.isWritable) return showLocked(ctx);

  const project = await pickProject(ctx, change.repoPath);
  if (!project) return;
  const name = await vscode.window.showInputBox({
    title: `AgentDesk: New Work Item ${key}`,
    prompt: `Title (branch ${branch} is linked to it)`,
    value: title,
    ignoreFocusOut: true,
    validateInput: (v) => {
      if (!v.trim()) return 'Enter a title.';
      if (!itemFolderName(key, v)) return 'Use at least one letter or digit.';
      return undefined;
    },
  });
  if (name === undefined) return;

  await write(ctx, 'New Work Item from branch', async () => {
    const created = await createItem(
      ctx.vaultRoot(),
      project.slug,
      { key, title: name, phase: initialPhase(configuredPhases((w) => ctx.log.warn(w))).name, branch },
      deps(ctx),
    );
    ctx.log.info(`Created work item ${created.id} for branch ${branch}`);
    await ctx.catalog.applyChanges([{ path: created.dir, kind: 'created' }]);
    await ctx.activeItem.set(created.id);
  });
}

/** Project QuickPick, projects listing the repo first; skipped when there is one candidate. */
async function pickProject(ctx: FeatureContext, repoPath: string): Promise<ProjectEntry | undefined> {
  const repo = pathKey(repoPath);
  const projects = ctx.catalog.projects().filter((p) => !p.warning);
  const owns = (p: ProjectEntry): boolean =>
    (p.project?.repos ?? []).some((r) => r.trim() && pathKey(r.trim()) === repo);
  const owners = projects.filter(owns);
  if (owners.length === 1) return owners[0];
  if (projects.length === 1) return projects[0];
  const sorted = [...projects].sort((a, b) => Number(owns(b)) - Number(owns(a)));
  const picked = await vscode.window.showQuickPick(
    sorted.map((p) => ({ label: p.name, description: owns(p) ? `${p.slug} · this repository` : p.slug, project: p })),
    { title: 'AgentDesk: project for the new work item', ignoreFocusOut: true },
  );
  return picked?.project;
}
