// Quick switcher (S-30, build prompt 7.3): Ctrl+Alt+P and the status bar
// click. Lists active work items of all projects from the catalog; VS Code's
// QuickPick does the fuzzy matching (label `$(icon) KEY title`, description
// project, detail phase · branch).
//
// Picking one runs core/workflow/switchTarget's plan:
// - "here": the folder is open already (or there is none): optional
//   checkout, then the last session (else the item panel) opens, no reload;
// - "open": optional checkout, then a pending-open note (pendingOpen.ts) and
//   `vscode.openFolder` — in a new window when this window has a running or
//   needs-input session, so that session keeps running.
// Checkout: a dirty tree asks first (modal; no stash); a failure shows
// git's message and nothing opens.

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { checkoutBranch, isDirty } from '../../core/git/branchOps';
import { GitNotFoundError, runGit } from '../../core/git/gitExec';
import { projectIcon } from '../../core/model/projectColors';
import { itemLabel, type ItemEntry } from '../../core/vault/itemRepo';
import { planSwitch, switchableItems, type Checkout } from '../../core/workflow/switchTarget';
import type { FeatureContext } from '../features/index';
import { OPEN_ITEM_COMMAND } from '../features/itemPanel';
import { configuredPhases } from '../features/items';
import { OPEN_SESSION_COMMAND } from '../tree/nodes/sessionNode';
import { writePendingOpen } from './pendingOpen';

export const QUICK_SWITCH_COMMAND = 'agentdesk.quickSwitch';

/** `<globalStorage>/runtime`, where the pending-open notes live. */
export function runtimeDir(ctx: FeatureContext): string {
  return path.join(ctx.extension.globalStorageUri.fsPath, 'runtime');
}

export async function quickSwitch(ctx: FeatureContext): Promise<void> {
  await ctx.catalog.ready();
  const items = switchableItems(
    ctx.catalog.allItems(),
    configuredPhases((w) => ctx.log.warn(w)),
  );
  if (!items.length) {
    void vscode.window.showInformationMessage('AgentDesk: there are no active work items.');
    return;
  }
  const activeId = ctx.activeItem.id();
  type Pick = vscode.QuickPickItem & { entry: ItemEntry };
  const picks: Pick[] = items.map((entry) => {
    const project = ctx.catalog.project(entry.projectSlug);
    const { codicon, prefix } = projectIcon(project?.project?.icon);
    const branch = entry.item?.branch?.trim();
    return {
      label: `${prefix ?? `$(${codicon})`} ${itemLabel(entry)}`,
      description: `${project?.name ?? entry.projectSlug}${entry.id === activeId ? ' · active' : ''}`,
      detail: [entry.phase ?? 'no phase', branch].filter(Boolean).join(' · '),
      entry,
    };
  });
  const picked = await vscode.window.showQuickPick(picks, {
    title: 'AgentDesk: Switch to Work Item',
    placeHolder: 'Type to find a work item in any project',
    matchOnDescription: true,
    matchOnDetail: true,
  });
  if (picked) await switchTo(ctx, picked.entry);
}

export async function switchTo(ctx: FeatureContext, entry: ItemEntry): Promise<void> {
  const repos = ctx.catalog.project(entry.projectSlug)?.project?.repos ?? [];
  const worktree = entry.item?.worktree?.trim();
  const repo = repos.map((r) => r.trim()).find(Boolean);
  const plan = planSwitch({
    worktree,
    branch: entry.item?.branch,
    worktreeExists: worktree ? await isDir(worktree) : false,
    repos,
    repoExists: repo ? await isDir(repo) : false,
    openFolders: (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
    hasLiveSession: ctx.statusBus.localLive().length > 0,
  });
  if (plan.kind === 'missing') {
    void vscode.window.showErrorMessage(
      `AgentDesk: the repository folder ${plan.folder} of ${itemLabel(entry)} does not exist.`,
    );
    return;
  }
  if (plan.checkout && !(await checkout(ctx, plan.checkout))) return;

  const sessions = ctx.catalog.sessionsOfItem(entry.id);
  const last = sessions.find((s) => !s.archived) ?? sessions[0];
  if (plan.kind === 'here') {
    await openHere(ctx, entry.id, last?.file);
    return;
  }
  try {
    await writePendingOpen(runtimeDir(ctx), { folder: plan.folder, itemId: entry.id, sessionFile: last?.file });
  } catch (err) {
    // The folder still opens; only the session must then be opened by hand.
    ctx.log.error(`Quick switcher: could not leave the pending-open note for ${plan.folder}`, err);
  }
  ctx.log.info(`Quick switcher: opening ${plan.folder} for ${entry.id}${plan.newWindow ? ' in a new window' : ''}.`);
  await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(plan.folder), {
    forceNewWindow: plan.newWindow,
  });
}

/** Sets the active item and opens its last session, else its item panel. */
export async function openHere(ctx: FeatureContext, itemId: string, sessionFile: string | undefined): Promise<void> {
  await ctx.activeItem.set(itemId);
  if (sessionFile) await vscode.commands.executeCommand(OPEN_SESSION_COMMAND, sessionFile);
  else await vscode.commands.executeCommand(OPEN_ITEM_COMMAND, itemId);
}

/** Checks out after asking over a dirty tree. False = cancelled or failed (message shown). */
async function checkout(ctx: FeatureContext, c: Checkout): Promise<boolean> {
  try {
    if (await isDirty(runGit, c.repo)) {
      const go = 'Check Out Anyway';
      const choice = await vscode.window.showWarningMessage(
        `${path.basename(c.repo)} has uncommitted changes. Check out ${c.branch}?`,
        {
          modal: true,
          detail:
            'Nothing is stashed: git keeps your changes when they do not conflict with the branch, and refuses the checkout otherwise.',
        },
        go,
      );
      if (choice !== go) return false;
    }
    await checkoutBranch(runGit, c.repo, c.branch);
    ctx.log.info(`Quick switcher: checked out ${c.branch} in ${c.repo}.`);
    return true;
  } catch (err) {
    const message =
      err instanceof GitNotFoundError ? 'git not found on PATH.' : err instanceof Error ? err.message : String(err);
    ctx.log.error(`Quick switcher: checkout of ${c.branch} in ${c.repo} failed: ${message}`, err);
    void vscode.window.showErrorMessage(`AgentDesk: ${message}`);
    return false;
  }
}

async function isDir(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}
