// Work items in the tree (S-06): children of each project from the catalog,
// plus "New Work Item", "Rename" and "Change Phase". S-28 adds "from ticket
// text" on top of core/vault/itemRepo.createItem.

import * as vscode from 'vscode';
import { findPhase, initialPhase, resolvePhases, type Phase } from '../../core/model/phases';
import { createItem, itemLabel, renameItem, setItemPhase, type ItemEntry } from '../../core/vault/itemRepo';
import { LockTimeoutError } from '../../core/vault/sharedLock';
import { itemFolderName } from '../../core/vault/slug';
import { type ProjectEntry } from '../../core/vault/vaultReader';
import { VaultWriteError } from '../../core/vault/vaultWriter';
import { VaultLockedError } from '../../core/vault/writeLock';
import type { AgentDeskNode } from '../tree/agentDeskTree';
import { ItemNode } from '../tree/nodes/itemNode';
import { ProjectNode } from '../tree/nodes/projectNode';
import type { Feature, FeatureContext } from './index';

export const NEW_ITEM_COMMAND = 'agentdesk.newItem';
export const RENAME_ITEM_COMMAND = 'agentdesk.renameItem';
export const CHANGE_PHASE_COMMAND = 'agentdesk.changePhase';

/**
 * Phases from `agentdesk.phases`, else the defaults. Invalid settings fall
 * back to the defaults; `onWarning` gets the reason. Read on each use.
 */
export function configuredPhases(onWarning?: (warning: string) => void): readonly Phase[] {
  const resolved = resolvePhases(vscode.workspace.getConfiguration('agentdesk').get<unknown>('phases'));
  if (resolved.warning) onWarning?.(resolved.warning);
  return resolved.phases;
}

export const itemsFeature: Feature = {
  id: 'items',
  activate(ctx) {
    const warned = new Set<string>();
    const warnOnce = (msg: string): void => {
      if (warned.has(msg)) return;
      warned.add(msg);
      ctx.log.warn(msg);
    };
    const phases = (): readonly Phase[] => configuredPhases(warnOnce);

    ctx.extension.subscriptions.push(
      ctx.tree.registerChildren(ProjectNode.kind, async (parent) => {
        if (!(parent instanceof ProjectNode)) return [];
        // Performance rule 3: items come from the catalog, not from disk.
        await ctx.catalog.ready();
        const list = phases();
        const items = ctx.catalog.itemsOf(parent.entry.slug).filter((i) => !i.archived);
        for (const i of items) {
          if (i.warning) warnOnce(`Work item "${i.id}": ${i.warning} (${i.file})`);
          else if (!findPhase(list, i.phase)) {
            warnOnce(`Work item "${i.id}": unknown phase "${i.phase ?? ''}" (${i.file})`);
          }
        }
        const labels = ctx.catalog.labels();
        return items.map((i) => new ItemNode(i, list, labels));
      }),
      vscode.commands.registerCommand(NEW_ITEM_COMMAND, (node?: AgentDeskNode) => newItem(ctx, phases(), node)),
      vscode.commands.registerCommand(RENAME_ITEM_COMMAND, (node?: AgentDeskNode) => rename(ctx, node)),
      vscode.commands.registerCommand(CHANGE_PHASE_COMMAND, (node?: AgentDeskNode) => changePhase(ctx, phases(), node)),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('agentdesk.phases')) ctx.tree.refresh();
      }),
    );
  },
};

async function newItem(ctx: FeatureContext, phases: readonly Phase[], node?: AgentDeskNode): Promise<void> {
  if (!ctx.writeLock.isWritable) return showLocked(ctx);
  const project = node instanceof ProjectNode ? node.entry : await pickProject(ctx);
  if (!project) return;
  const title = 'AgentDesk: New Work Item';

  const key = await vscode.window.showInputBox({
    title: `${title} in ${project.name} (1/2)`,
    prompt: 'Key (optional), e.g. a Jira key',
    placeHolder: 'SHOP-482',
    ignoreFocusOut: true,
  });
  if (key === undefined) return;

  const name = await vscode.window.showInputBox({
    title: `${title} in ${project.name} (2/2)`,
    prompt: 'Title',
    placeHolder: 'Checkout discount codes',
    ignoreFocusOut: true,
    validateInput: (value) => {
      if (!value.trim()) return 'Enter a title.';
      if (!itemFolderName(key, value)) return 'Use at least one letter or digit.';
      return undefined;
    },
  });
  if (name === undefined) return;

  await write(ctx, 'New Work Item', async () => {
    const created = await createItem(
      ctx.vaultRoot(),
      project.slug,
      { key: key.trim() || undefined, title: name, phase: initialPhase(phases).name },
      deps(ctx),
    );
    ctx.log.info(`Created work item ${created.id} at ${created.file}`);
    await ctx.catalog.applyChanges([{ path: created.dir, kind: 'created' }]);
  });
}

async function rename(ctx: FeatureContext, node?: AgentDeskNode): Promise<void> {
  if (!ctx.writeLock.isWritable) return showLocked(ctx);
  const item = node instanceof ItemNode ? node.entry : await pickItem(ctx, 'Rename work item');
  if (!item) return;
  const title = await vscode.window.showInputBox({
    title: `AgentDesk: Rename ${item.key ?? item.title}`,
    prompt: 'New title (the vault folder keeps its name)',
    value: item.title,
    ignoreFocusOut: true,
    validateInput: (value) => (value.trim() ? undefined : 'Enter a title.'),
  });
  if (title === undefined || title.trim() === item.title) return;
  await write(ctx, 'Rename', async () => {
    await renameItem(item.file, title, deps(ctx));
    await ctx.catalog.applyChanges([{ path: item.file, kind: 'changed' }]);
  });
}

async function changePhase(ctx: FeatureContext, phases: readonly Phase[], node?: AgentDeskNode): Promise<void> {
  if (!ctx.writeLock.isWritable) return showLocked(ctx);
  const item = node instanceof ItemNode ? node.entry : await pickItem(ctx, 'Change phase of');
  if (!item) return;
  const current = findPhase(phases, item.phase);
  const picked = await vscode.window.showQuickPick(
    phases.map((p) => ({
      label: `$(${p.icon ?? 'circle-large-outline'}) ${p.name}`,
      description: p === current ? 'current' : undefined,
      phase: p,
    })),
    {
      title: `AgentDesk: Change Phase of ${itemLabel(item)}`,
      placeHolder: current
        ? `Now: ${current.name}`
        : `Now: ${item.phase ? `"${item.phase}" (unknown phase)` : 'no phase'}`,
    },
  );
  if (!picked || picked.phase === current) return;
  await write(ctx, 'Change Phase', async () => {
    await setItemPhase(item.file, picked.phase.name, deps(ctx));
    await ctx.catalog.applyChanges([{ path: item.file, kind: 'changed' }]);
  });
}

/** Project QuickPick from the catalog (palette use without a tree node). */
export async function pickProject(ctx: FeatureContext): Promise<ProjectEntry | undefined> {
  await ctx.catalog.ready();
  const projects = ctx.catalog.projects().filter((p) => !p.warning);
  if (!projects.length) {
    void vscode.window.showInformationMessage('AgentDesk: create a project first.');
    return undefined;
  }
  if (projects.length === 1) return projects[0];
  const picked = await vscode.window.showQuickPick(
    projects.map((p) => ({ label: p.name, description: p.slug, project: p })),
    { title: 'AgentDesk: pick a project' },
  );
  return picked?.project;
}

/** Work item QuickPick from the catalog, all projects, archived hidden. */
export async function pickItem(ctx: FeatureContext, verb: string): Promise<ItemEntry | undefined> {
  await ctx.catalog.ready();
  const items = ctx.catalog.allItems().filter((i) => !i.archived && !i.warning);
  if (!items.length) {
    void vscode.window.showInformationMessage('AgentDesk: there are no work items yet.');
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    items.map((i) => ({
      label: itemLabel(i),
      description: `${ctx.catalog.project(i.projectSlug)?.name ?? i.projectSlug} · ${i.phase ?? 'no phase'}`,
      item: i,
    })),
    { title: `AgentDesk: ${verb}…`, matchOnDescription: true },
  );
  return picked?.item;
}

export function deps(ctx: FeatureContext): {
  writeLock: FeatureContext['writeLock'];
  vaultLock: FeatureContext['vaultLock'];
} {
  return { writeLock: ctx.writeLock, vaultLock: ctx.vaultLock };
}

export async function write(ctx: FeatureContext, what: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (err) {
    if (err instanceof VaultLockedError) return showLocked(ctx);
    const message =
      err instanceof VaultWriteError || err instanceof LockTimeoutError
        ? err.message
        : `${what} failed: ${err instanceof Error ? err.message : String(err)}`;
    ctx.log.error(`${what} failed: ${message}`, err);
    void vscode.window.showErrorMessage(`AgentDesk: ${message}`);
  }
}

export function showLocked(ctx: FeatureContext): void {
  const s = ctx.writeLock.state;
  const reason = s.locked ? s.reason : 'unknown reason';
  void vscode.window.showErrorMessage(`AgentDesk: the vault is write-locked, nothing was written. ${reason}`);
}
