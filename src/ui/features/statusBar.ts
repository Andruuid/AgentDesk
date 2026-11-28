// Status bar: the active work item (S-09). Text and color come from the pure
// core/model/activeItemLabel; state lives in ctx.activeItem (workspaceState).
//
// Commands: "Set Active Work Item" (tree context menu; from the palette it
// asks), "Clear Active Work Item", and "Pick Active Work Item" — the status
// bar click until S-30, which pointed STATUS_BAR_CLICK_COMMAND at the quick
// switcher; the pick command stays.

import * as vscode from 'vscode';
import { activeItemLabel } from '../../core/model/activeItemLabel';
import { itemLabel, type ItemEntry } from '../../core/vault/itemRepo';
import { QUICK_SWITCH_COMMAND } from '../switcher/quickSwitcher';
import type { AgentDeskNode } from '../tree/agentDeskTree';
import { ItemNode } from '../tree/nodes/itemNode';
import type { Feature, FeatureContext } from './index';
import { configuredPhases, pickItem } from './items';

export const SET_ACTIVE_ITEM_COMMAND = 'agentdesk.setActiveItem';
export const CLEAR_ACTIVE_ITEM_COMMAND = 'agentdesk.clearActiveItem';
export const PICK_ACTIVE_ITEM_COMMAND = 'agentdesk.pickActiveItem';
/** What a status bar click runs: the quick switcher (S-30). */
export const STATUS_BAR_CLICK_COMMAND = QUICK_SWITCH_COMMAND;

export const statusBarFeature: Feature = {
  id: 'statusBar',
  activate(ctx) {
    const bar = vscode.window.createStatusBarItem('agentdesk.activeItem', vscode.StatusBarAlignment.Left, 100);
    bar.name = 'AgentDesk Active Work Item';
    bar.command = STATUS_BAR_CLICK_COMMAND;

    const render = (): void => {
      const id = ctx.activeItem.id();
      const entry = id ? ctx.catalog.item(id) : undefined;
      const project = ctx.catalog.project(entry?.projectSlug ?? id?.split('/')[0] ?? '');
      // Phases are read on each render; invalid settings warn in items.ts.
      const view = activeItemLabel(id, entry, project, configuredPhases());
      bar.text = view.text;
      bar.tooltip = view.tooltip;
      bar.color =
        view.color?.kind === 'theme'
          ? new vscode.ThemeColor(view.color.id)
          : view.color?.kind === 'hex'
            ? view.color.value
            : undefined;
      bar.backgroundColor = view.stale ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
      bar.show();
    };

    ctx.extension.subscriptions.push(
      bar,
      ctx.activeItem.onDidChange(render),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('agentdesk.phases')) render();
      }),
      vscode.commands.registerCommand(SET_ACTIVE_ITEM_COMMAND, (arg?: AgentDeskNode | string) => setActive(ctx, arg)),
      vscode.commands.registerCommand(CLEAR_ACTIVE_ITEM_COMMAND, () => ctx.activeItem.set(undefined)),
      vscode.commands.registerCommand(PICK_ACTIVE_ITEM_COMMAND, () => pickActive(ctx)),
    );
    // Restore after reload: the id is in workspaceState; render once the catalog has loaded.
    void ctx.catalog.ready().then(render, (err: unknown) => ctx.log.error('Active item: catalog load failed', err));
  },
};

/**
 * Sets the active item from a tree node, an item id (`<slug>/<folder>`, for
 * other features and tests) or, without an argument, a QuickPick. Returns
 * the active id afterwards.
 */
async function setActive(ctx: FeatureContext, arg?: AgentDeskNode | string): Promise<string | undefined> {
  let entry: ItemEntry | undefined;
  if (arg instanceof ItemNode) entry = arg.entry;
  else if (typeof arg === 'string') {
    await ctx.catalog.ready();
    entry = ctx.catalog.item(arg);
    if (!entry) {
      ctx.log.warn(`Set Active Work Item: no work item "${arg}"`);
      return ctx.activeItem.id();
    }
  } else entry = await pickItem(ctx, 'Set active work item');
  if (entry) await ctx.activeItem.set(entry.id);
  return ctx.activeItem.id();
}

async function pickActive(ctx: FeatureContext): Promise<void> {
  await ctx.catalog.ready();
  const currentId = ctx.activeItem.id();
  const items = ctx.catalog.allItems().filter((i) => !i.archived && !i.warning);
  type Pick = vscode.QuickPickItem & { id?: string; clear?: true };
  const picks: Pick[] = items.map((i) => ({
    label: itemLabel(i),
    description: `${ctx.catalog.project(i.projectSlug)?.name ?? i.projectSlug} · ${i.phase ?? 'no phase'}${i.id === currentId ? ' · active' : ''}`,
    id: i.id,
  }));
  if (currentId) picks.push({ label: '$(close) Clear active work item', clear: true, alwaysShow: true });
  if (!items.length && !currentId) {
    void vscode.window.showInformationMessage('AgentDesk: there are no work items yet.');
    return;
  }
  const picked = await vscode.window.showQuickPick(picks, {
    title: 'AgentDesk: Set Active Work Item',
    placeHolder: 'Pick the work item you are working on',
    matchOnDescription: true,
  });
  if (!picked) return;
  await ctx.activeItem.set(picked.clear ? undefined : picked.id);
}
