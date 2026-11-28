// "New Work Item from Ticket Text" (S-28, build prompt 7.1).
//
// Reads the clipboard, detects key and title (core/workflow/ticketParser),
// lets the user confirm both, picks the project (default: the active item's)
// and creates the item through itemRepo.createItem. The clipboard text is
// saved as `context/ticket.md`. Then, if the project has repos, it offers to
// create (or link) the suggested branch `feature/<KEY>-<slug>` from HEAD
// and optionally a worktree at `<worktreeRoot>/<project-slug>/<item-folder>`;
// both are stored in item.md (`branch`, `worktree`; S-20 uses `worktree` as
// the session cwd). Git failures leave the item in place and show git's
// message.

import * as path from 'node:path';
import * as vscode from 'vscode';
import { createBranch } from '../../core/git/branchOps';
import { GitNotFoundError, gitWithTimeout, runGit } from '../../core/git/gitExec';
import { addWorktree, assertRootOutsideVault, resolveWorktreeRoot, worktreePath } from '../../core/git/worktreeOps';
import { initialPhase, type Phase } from '../../core/model/phases';
import { addContextBytes } from '../../core/vault/contextRepo';
import { createItem, itemLabel, updateItem, type CreatedItem, type ItemPatch } from '../../core/vault/itemRepo';
import { itemFolderName, sanitizeKey } from '../../core/vault/slug';
import { type ProjectEntry } from '../../core/vault/vaultReader';
import { branchNameProblem, suggestBranchName } from '../../core/workflow/branchName';
import { parseTicket } from '../../core/workflow/ticketParser';
import type { AgentDeskNode } from '../tree/agentDeskTree';
import { ProjectNode } from '../tree/nodes/projectNode';
import type { Feature, FeatureContext } from './index';
import { configuredPhases, deps, showLocked, write } from './items';

export const NEW_ITEM_FROM_TICKET_COMMAND = 'agentdesk.newItemFromTicket';
export const WORKTREE_ROOT_SETTING = 'worktreeRoot';
export const TICKET_FILE = 'ticket.md';

/** `git worktree add` checks out the whole tree; give it time. */
const WORKTREE_TIMEOUT_MS = 10 * 60_000;

type GitAction = 'branch' | 'worktree' | 'none';

export const ticketItemsFeature: Feature = {
  id: 'ticketItems',
  activate(ctx) {
    ctx.extension.subscriptions.push(
      vscode.commands.registerCommand(NEW_ITEM_FROM_TICKET_COMMAND, (node?: AgentDeskNode) =>
        fromTicket(
          ctx,
          configuredPhases((w) => ctx.log.warn(w)),
          node,
        ),
      ),
    );
  },
};

async function fromTicket(ctx: FeatureContext, phases: readonly Phase[], node?: AgentDeskNode): Promise<void> {
  if (!ctx.writeLock.isWritable) return showLocked(ctx);
  const ticket = await vscode.env.clipboard.readText();
  const parsed = parseTicket(ticket);
  const title = 'AgentDesk: New Work Item from Ticket Text';

  const key = await vscode.window.showInputBox({
    title: `${title} (1/2)`,
    prompt: parsed.key ? 'Key found in the clipboard text (optional, edit if needed)' : 'No key found. Key (optional)',
    placeHolder: 'SHOP-482',
    value: parsed.key ?? '',
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim() && !sanitizeKey(v) ? 'Use letters, digits, "-" or "_".' : undefined),
  });
  if (key === undefined) return;

  const name = await vscode.window.showInputBox({
    title: `${title} (2/2)`,
    prompt: parsed.title ? 'Title found in the clipboard text' : 'Title',
    placeHolder: 'Checkout discount codes',
    value: parsed.title ?? (parsed.key ? '' : (parsed.firstLine ?? '')),
    ignoreFocusOut: true,
    validateInput: (v) => {
      if (!v.trim()) return 'Enter a title.';
      if (!itemFolderName(key, v)) return 'Use at least one letter or digit.';
      return undefined;
    },
  });
  if (name === undefined) return;

  const project = node instanceof ProjectNode ? node.entry : await pickProjectActiveFirst(ctx);
  if (!project) return;

  // Git choices are made before anything is written, so Escape leaves no item.
  const git = await askGit(ctx, project, key.trim() || undefined, name.trim());
  if (git === null) return;

  await write(ctx, 'New Work Item from Ticket Text', async () => {
    const created = await createItem(
      ctx.vaultRoot(),
      project.slug,
      { key: key.trim() || undefined, title: name, phase: initialPhase(phases).name },
      deps(ctx),
    );
    ctx.log.info(`Created work item ${created.id} at ${created.file}`);
    if (ticket.trim()) {
      await addContextBytes(created.dir, TICKET_FILE, [Buffer.from(ticket, 'utf8')], deps(ctx));
    }
    await ctx.catalog.applyChanges([{ path: created.dir, kind: 'created' }]);
    if (git) await runGitSteps(ctx, project, created, git);
    else
      void vscode.window.showInformationMessage(`AgentDesk: created ${itemLabel({ key: key.trim(), title: name })}.`);
  });
}

interface GitPlan {
  readonly action: Exclude<GitAction, 'none'>;
  readonly repo: string;
  readonly branch: string;
  readonly worktreeRoot: string;
}

/** undefined: no git step; null: cancelled. */
async function askGit(
  ctx: FeatureContext,
  project: ProjectEntry,
  key: string | undefined,
  title: string,
): Promise<GitPlan | undefined | null> {
  const repos = (project.project?.repos ?? []).map((r) => r.trim()).filter(Boolean);
  if (!repos.length) {
    ctx.log.info(`Project ${project.slug} has no repos; no branch or worktree offered.`);
    return undefined;
  }
  const suggested = suggestBranchName(key, title);
  const picked = await vscode.window.showQuickPick(
    [
      { label: '$(git-branch) Create branch', description: suggested, action: 'branch' as GitAction },
      {
        label: '$(folder-library) Create worktree',
        description: 'branch plus a separate folder for it',
        action: 'worktree' as GitAction,
      },
      { label: 'Neither', action: 'none' as GitAction },
    ],
    { title: 'AgentDesk: branch or worktree for the new work item?', ignoreFocusOut: true },
  );
  if (!picked) return null;
  if (picked.action === 'none') return undefined;

  let repo = repos[0]!;
  if (repos.length > 1) {
    const r = await vscode.window.showQuickPick(
      repos.map((p) => ({ label: path.basename(p), description: p, repo: p })),
      { title: 'AgentDesk: repository for the branch', ignoreFocusOut: true },
    );
    if (!r) return null;
    repo = r.repo;
  }

  const branch = await vscode.window.showInputBox({
    title: 'AgentDesk: branch name',
    prompt: `Created from HEAD of ${path.basename(repo)} without checkout; an existing branch is linked.`,
    value: suggested,
    ignoreFocusOut: true,
    validateInput: (v) => branchNameProblem(v.trim()),
  });
  if (branch === undefined) return null;

  const worktreeRoot = resolveWorktreeRoot(
    vscode.workspace.getConfiguration('agentdesk').get<string>(WORKTREE_ROOT_SETTING),
  );
  if (picked.action === 'worktree') {
    try {
      assertRootOutsideVault(worktreeRoot, ctx.vaultRoot());
    } catch (err) {
      void vscode.window.showErrorMessage(`AgentDesk: ${errorText(err)} Nothing was created.`);
      return null;
    }
  }
  return { action: picked.action, repo, branch: branch.trim(), worktreeRoot };
}

async function runGitSteps(
  ctx: FeatureContext,
  project: ProjectEntry,
  created: CreatedItem,
  plan: GitPlan,
): Promise<void> {
  const patch: { -readonly [K in keyof ItemPatch]: ItemPatch[K] } = {};
  const done: string[] = [];
  try {
    const br = await createBranch(runGit, plan.repo, plan.branch);
    patch.branch = br.name;
    done.push(`${br.created ? 'created' : 'linked existing'} branch ${br.name}`);
    if (plan.action === 'worktree') {
      const target = worktreePath(plan.worktreeRoot, project.slug, created.folder);
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `AgentDesk: creating worktree ${target}…` },
        () =>
          addWorktree(gitWithTimeout(WORKTREE_TIMEOUT_MS), plan.repo, target, br.name, { vaultRoot: ctx.vaultRoot() }),
      );
      patch.worktree = target;
      done.push(`worktree at ${target}`);
    }
  } catch (err) {
    const message = err instanceof GitNotFoundError ? 'git not found on PATH.' : errorText(err);
    ctx.log.error(`Git step for ${created.id} failed: ${message}`, err);
    void vscode.window.showErrorMessage(
      `AgentDesk: work item created${done.length ? ` (${done.join(', ')})` : ''}, but: ${message}`,
    );
  } finally {
    if (Object.keys(patch).length) {
      await updateItem(created.file, patch, deps(ctx));
      await ctx.catalog.applyChanges([{ path: created.file, kind: 'changed' }]);
    }
  }
  if (!done.length || (plan.action === 'worktree' && !patch.worktree)) return;
  const open = patch.worktree ? 'Open Worktree' : undefined;
  const choice = await vscode.window.showInformationMessage(
    `AgentDesk: created ${created.folder}; ${done.join(', ')}.`,
    ...(open ? [open] : []),
  );
  if (choice && choice === open && patch.worktree) {
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(patch.worktree), {
      forceNewWindow: true,
    });
  }
}

/** Project QuickPick with the active item's project first and preselected. */
async function pickProjectActiveFirst(ctx: FeatureContext): Promise<ProjectEntry | undefined> {
  await ctx.catalog.ready();
  const projects = ctx.catalog.projects().filter((p) => !p.warning);
  if (!projects.length) {
    void vscode.window.showInformationMessage('AgentDesk: create a project first.');
    return undefined;
  }
  if (projects.length === 1) return projects[0];
  const activeSlug = ctx.activeItem.get()?.projectSlug;
  const sorted = [...projects].sort((a, b) => Number(b.slug === activeSlug) - Number(a.slug === activeSlug));
  const picked = await vscode.window.showQuickPick(
    sorted.map((p) => ({
      label: p.name,
      description: p.slug === activeSlug ? `${p.slug} · active item's project` : p.slug,
      project: p,
    })),
    { title: 'AgentDesk: project for the new work item', ignoreFocusOut: true },
  );
  return picked?.project;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
