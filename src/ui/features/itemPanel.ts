// "Open Work Item" (S-12): the detail panel of a work item. One panel per
// item; opening it again reveals it. Reached from a board card click
// (features/board.ts runs OPEN_ITEM_COMMAND), the tree's item context menu
// and the command palette (quick pick).
//
// Argument: an ItemNode (tree), an item id `<projectSlug>/<folder>` (board,
// later slices) or nothing (pick).

import * as vscode from 'vscode';
import { LastEditorTracker } from '../chat/insertAtCursor';
import type { AgentDeskNode } from '../tree/agentDeskTree';
import { ItemNode } from '../tree/nodes/itemNode';
import { ItemPanel } from '../webviews/itemPanel';
import { contextActions } from './contextFiles';
import type { Feature } from './index';
import { pickItem } from './items';

export const OPEN_ITEM_COMMAND = 'agentdesk.openItem';

export const itemPanelFeature: Feature = {
  id: 'itemPanel',
  activate(ctx) {
    const panels = new Map<string, ItemPanel>();
    const editors = new LastEditorTracker();
    const actions = contextActions(ctx);

    const open = async (arg?: AgentDeskNode | string): Promise<void> => {
      const itemId =
        arg instanceof ItemNode ? arg.entry.id : typeof arg === 'string' ? arg : (await pickItem(ctx, 'Open'))?.id;
      if (!itemId) return;
      const existing = panels.get(itemId);
      if (existing) return existing.reveal();
      await ctx.catalog.ready();
      const raced = panels.get(itemId);
      if (raced) return raced.reveal();
      if (!ctx.catalog.item(itemId)) {
        void vscode.window.showWarningMessage(`AgentDesk: the work item ${itemId} is no longer in the vault.`);
        return;
      }
      const panel = ItemPanel.create(itemId, {
        extension: ctx.extension,
        log: ctx.log,
        catalog: ctx.catalog,
        liveStatus: ctx.liveStatus,
        editors,
        actions,
      });
      panel.onDidDispose(() => {
        if (panels.get(itemId) === panel) panels.delete(itemId);
      });
      panels.set(itemId, panel);
    };

    ctx.extension.subscriptions.push(editors, vscode.commands.registerCommand(OPEN_ITEM_COMMAND, open), {
      dispose: () => [...panels.values()].forEach((p) => p.dispose()),
    });
  },
};
